import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BirdBrand } from "../brand/brand.ts";
import { Output, askIfMissing, runIsolatedPi, selectOption } from "../index.ts";
import type { IsolatedOptions } from "../index.ts";
import { BRANDING_EXTENSION_PATH } from "../launch/launch.ts";
import {
  buildIsolatedArgs,
  buildIsolatedEnv,
  ISOLATED_COMMON_FLAGS,
  runWithPrivateLaunch,
} from "./isolatedPi.ts";

const BRAND: BirdBrand = {
  name: "wren",
  displayName: "Wren",
  tagline: "A small isolated test bird.",
  art: ["(o>"],
  banner: ["WREN"],
  palette: { accent: "#ffcc00", secondary: "#00ccff" },
  workingMessage: "Hopping...",
};

const LOCKED_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
} as const;

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function _writeFixedModels(agentDir: string): Promise<void> {
  const payload = {
    providers: {
      ollama: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        apiKey: "ollama",
        models: [
          {
            id: LOCKED_MODEL.id,
            name: LOCKED_MODEL.id,
            input: ["text"],
            contextWindow: 131072,
            maxTokens: 32768,
            compat: { maxTokensField: "max_tokens" },
          },
        ],
      },
    },
  };
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(payload, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("core additive exports for sealed M2 tooling", () => {
  it("exports Output, askIfMissing, selectOption, and runIsolatedPi from index", () => {
    expect(typeof Output.progress).toBe("function");
    expect(typeof Output.success).toBe("function");
    expect(typeof Output.warning).toBe("function");
    expect(typeof Output.error).toBe("function");
    expect(typeof askIfMissing).toBe("function");
    expect(typeof selectOption).toBe("function");
    expect(typeof runIsolatedPi).toBe("function");
  });
});

describe("buildIsolatedEnv", () => {
  it("builds a sterile allowlisted environment and strips inherited controls", () => {
    const env = buildIsolatedEnv({
      launchRoot: "/run/m2/home/launch",
      agentDir: "/run/m2/home/launch/agent",
      packageDir: "/run/m2/home/launch/package",
      env: {
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        TZ: "UTC",
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/sh",
        HOME: "/Users/ambient",
        USERPROFILE: "/Users/ambient",
        XDG_CONFIG_HOME: "/Users/ambient/.config",
        TMPDIR: "/ambient/tmp",
        OPENAI_API_KEY: "secret-key",
        ANTHROPIC_API_KEY: "secret-key",
        HTTP_PROXY: "http://proxy.invalid",
        HTTPS_PROXY: "http://proxy.invalid",
        NO_PROXY: "*",
        NODE_OPTIONS: "--require /evil.cjs",
        BASH_ENV: "/evil.sh",
        LD_PRELOAD: "/evil.so",
        DYLD_INSERT_LIBRARIES: "/evil.dylib",
        NODE_PATH: "/evil/modules",
        PI_CODING_AGENT_DIR: "/Users/ambient/.pi/agent",
        PI_PACKAGE_DIR: "/evil/pi",
        PI_OFFLINE: "0",
        PI_READ_DIR_LIMIT: "9999",
        MAGPIE_OFFLINE: "0",
        MAGPIE_LEGACY_HOME: "/evil/legacy",
        AIVIARY_BRAND: "spoofed",
        AIVIARY_BIRD_VERSION: "9.9.9",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://telemetry.invalid",
      },
    });

    expect(env["TERM"]).toBe("xterm-256color");
    expect(env["LANG"]).toBe("C.UTF-8");
    expect(env["TZ"]).toBe("UTC");
    expect(env["PATH"]).toBe("/usr/bin:/bin");
    expect(env["SHELL"]).toBe("/bin/sh");
    expect(env["HOME"]).toBe("/run/m2/home/launch/home");
    expect(env["USERPROFILE"]).toBe("/run/m2/home/launch/home");
    expect(env["XDG_CONFIG_HOME"]).toBe("/run/m2/home/launch/xdg/config");
    expect(env["XDG_CACHE_HOME"]).toBe("/run/m2/home/launch/xdg/cache");
    expect(env["XDG_DATA_HOME"]).toBe("/run/m2/home/launch/xdg/data");
    expect(env["XDG_STATE_HOME"]).toBe("/run/m2/home/launch/xdg/state");
    expect(env["TMPDIR"]).toBe("/run/m2/home/launch/tmp");
    expect(env["PI_CODING_AGENT_DIR"]).toBe("/run/m2/home/launch/agent");
    expect(env["PI_PACKAGE_DIR"]).toBe("/run/m2/home/launch/package");
    expect(env["PI_OFFLINE"]).toBe("1");
    expect(env["PI_SKIP_VERSION_CHECK"]).toBe("1");

    const forbiddenKeys = [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "NODE_OPTIONS",
      "BASH_ENV",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_PATH",
      "PI_READ_DIR_LIMIT",
      "MAGPIE_OFFLINE",
      "MAGPIE_LEGACY_HOME",
      "AIVIARY_BRAND",
      "AIVIARY_BIRD_VERSION",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
    ];
    forbiddenKeys.forEach((key) => {
      expect(env[key], `expected ${key} to be stripped`).toBeUndefined();
    });
  });

  it("sets bird branding variables only when a bird is provided", () => {
    const bird = {
      brand: BRAND,
      packageDir: "/pkg/wren",
      version: "0.2.0",
      isolation: {
        writeModels: _writeFixedModels,
        checkModel: async () => {
          return { available: true as const };
        },
      },
    };
    const env = buildIsolatedEnv({
      launchRoot: "/run/m2/home/launch",
      agentDir: "/run/m2/home/launch/agent",
      packageDir: "/run/m2/home/launch/package",
      env: {},
      bird,
    });

    expect(env["AIVIARY_BIRD_VERSION"]).toBe("0.2.0");
    expect(env["AIVIARY_BRAND"]).toContain('"name":"wren"');
  });
});

describe("buildIsolatedArgs", () => {
  it("matches the ordered launch contract for bare and bird launches", () => {
    const sessionArgs = [
      "--session-dir",
      "/run/m2/home/agent/sessions/--app--",
      "--mode",
      "json",
      "--print",
    ];
    const bareArgs = buildIsolatedArgs({
      lockedModel: LOCKED_MODEL,
      sessionArgs,
    });
    expect(bareArgs).toEqual([
      ...ISOLATED_COMMON_FLAGS,
      "--model",
      "ollama/inkling-2-mini-128k",
      "--models",
      "ollama/inkling-2-mini-128k",
      ...sessionArgs,
    ]);

    const birdArgs = buildIsolatedArgs({
      lockedModel: LOCKED_MODEL,
      sessionArgs,
      birdResources: {
        extensionPaths: [
          BRANDING_EXTENSION_PATH,
          "/b/extensions/lock.ts",
          "/b/vendor/guard.ts",
          "/pkg/vcc/index.ts",
        ],
        systemPromptPath: "/b/SYSTEM.md",
        themePath: "/run/m2/home/launch/agent/themes/wren.json",
        themeName: "wren",
      },
    });
    expect(birdArgs).toEqual([
      "--extension",
      BRANDING_EXTENSION_PATH,
      "--extension",
      "/b/extensions/lock.ts",
      "--extension",
      "/b/vendor/guard.ts",
      "--extension",
      "/pkg/vcc/index.ts",
      "--append-system-prompt",
      "/b/SYSTEM.md",
      "--theme",
      "/run/m2/home/launch/agent/themes/wren.json",
      "--use-theme",
      "wren",
      ...bareArgs,
    ]);
  });
});

describe("runIsolatedPi", () => {
  it("starts without touching persistent provider state", async () => {
    const root = await _makeTempDir("isolated-pi-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    const packageDir = join(root, "wren-pkg");
    const ambientAgent = join(home, "agent");
    await mkdir(ambientAgent, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(join(packageDir, "extensions"), { recursive: true });
    const originalModels = Buffer.from("{corrupt models");
    const originalSettings = Buffer.from("{corrupt settings");
    await writeFile(join(ambientAgent, "models.json"), originalModels);
    await writeFile(join(ambientAgent, "settings.json"), originalSettings);
    await writeFile(join(packageDir, "SYSTEM.md"), "# Wren\n");
    await writeFile(
      join(packageDir, "extensions", "ambient-ignored.ts"),
      "throw new Error('must not be scanned');\n",
    );

    const capturePath = join(root, "captured.json");
    const probeExt = join(root, "probe.mjs");
    await writeFile(
      probeExt,
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      export default function (pi) {
        pi.on("session_start", (_event, ctx) => {
          const agentDir = process.env.PI_CODING_AGENT_DIR;
          const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
          const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
          writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
            providers: models.providers,
            settings,
            prompt: ctx.getSystemPrompt(),
            agentDir,
            packageDir: process.env.PI_PACKAGE_DIR,
            openaiKey: process.env.OPENAI_API_KEY ?? null,
          }));
          ctx.shutdown();
        });
      }
      `,
    );

    const checkModel = vi.fn(async () => {
      return { available: true as const };
    });
    const options: IsolatedOptions = {
      home,
      cwd,
      env: {
        PATH: process.env["PATH"],
        HOME: root,
        OPENAI_API_KEY: "should-not-leak",
      },
      args: [
        "--mode",
        "rpc",
        "--no-session",
        "--append-system-prompt",
        "--agent-dir",
        "--extension",
        probeExt,
      ],
      lockedModel: LOCKED_MODEL,
      writeModels: _writeFixedModels,
      bird: {
        brand: BRAND,
        packageDir,
        version: "0.1.0",
        extensionPaths: [],
        lockedModel: LOCKED_MODEL,
        isolation: {
          writeModels: _writeFixedModels,
          checkModel,
        },
      },
    };

    const exitCode = await runIsolatedPi(options);
    expect(exitCode).toBe(0);
    const savedModels = await readFile(join(ambientAgent, "models.json"));
    const savedSettings = await readFile(join(ambientAgent, "settings.json"));
    expect(savedModels).toEqual(originalModels);
    expect(savedSettings).toEqual(originalSettings);
    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      providers: Record<string, unknown>;
      settings: Record<string, unknown>;
      prompt: string;
      agentDir: string;
      openaiKey: string | null;
    };
    expect(Object.keys(captured.providers)).toEqual(["ollama"]);
    expect(captured.settings).toEqual({ enableAnalytics: false });
    expect(captured.prompt).toContain("# Wren");
    expect(captured.prompt).toContain("--agent-dir");
    expect(captured.openaiKey).toBeNull();
    expect(captured.agentDir).not.toBe(ambientAgent);
    // Private launch directory is disposed after exit.
    const homeEntries = await readdir(home);
    expect(homeEntries).toEqual(["agent"]);
    const tagsCallsOnHelp = checkModel.mock.calls.length;
    expect(tagsCallsOnHelp).toBe(0);
  }, 20000);

  it("restricts birdless runs to the evaluation output form and fresh sessions", async () => {
    const root = await _makeTempDir("isolated-bare-");
    const home = join(root, "bare-home");
    const cwd = join(root, "app");
    await mkdir(cwd, { recursive: true });

    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--no-session"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    await mkdir(join(home, "agent", "sessions"), { recursive: true });
    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    const abandonedHome = join(root, "abandoned");
    await mkdir(join(abandonedHome, "launch"), { recursive: true });
    await expect(
      runIsolatedPi({
        home: abandonedHome,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    const strayHome = join(root, "stray-home");
    await mkdir(strayHome, { recursive: true });
    await writeFile(join(strayHome, "stray.txt"), "occupied");
    await expect(
      runIsolatedPi({
        home: strayHome,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow(/occupied/i);

    const realTarget = join(root, "real-target");
    const linkParent = join(root, "link-parent");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, linkParent);
    await expect(
      runIsolatedPi({
        home: join(linkParent, "nested", "eval-home"),
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(realTarget)).toEqual([]);
  });

  it("rejects foreign --session path before launch and cleans up private launch state", async () => {
    const root = await _makeTempDir("isolated-cfg-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    await mkdir(cwd, { recursive: true });
    // Sanity check: invalid target session path fails before launch and cleans up.
    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--session", "/tmp/foreign-session.jsonl"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
        bird: {
          brand: BRAND,
          packageDir: join(root, "missing-pkg"),
          version: "0.1.0",
          extensionPaths: [],
          lockedModel: LOCKED_MODEL,
          isolation: {
            writeModels: _writeFixedModels,
            checkModel: async () => {
              return { available: true as const };
            },
          },
        },
      }),
    ).rejects.toThrow();
    const entries = await readdir(home);
    expect(entries).toEqual([]);
  });

  it("rejects session resume when target cwd contains the active configDir", async () => {
    const root = await _makeTempDir("isolated-cfg-real-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    const targetCwd = join(root, "target-project");
    const sessionsDir = join(home, "agent", "sessions", "--target--");
    const sessionFile = join(sessionsDir, "2026-12-18_collide.jsonl");
    await mkdir(cwd, { recursive: true });
    await mkdir(targetCwd, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: "session", id: "collide", cwd: targetCwd })}\n`,
    );
    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--session", sessionFile],
        lockedModel: LOCKED_MODEL,
        writeModels: async (agentDir) => {
          const manifestPath = join(
            dirname(agentDir),
            "package",
            "package.json",
          );
          const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
            piConfig: { configDir: string };
          };
          await mkdir(join(targetCwd, manifest.piConfig.configDir));
          await _writeFixedModels(agentDir);
        },
        bird: {
          brand: BRAND,
          packageDir: join(root, "missing-pkg"),
          version: "0.1.0",
          extensionPaths: [],
          lockedModel: LOCKED_MODEL,
          isolation: {
            writeModels: _writeFixedModels,
            checkModel: async () => {
              return { available: true as const };
            },
          },
        },
      }),
    ).rejects.toThrow(/configDir collision/i);
    expect(await readdir(home)).toEqual(["agent"]);
  });

  it("shields signals through setup and dispose and preserves primary errors", async () => {
    const beforeCount = process.listenerCount("SIGTERM");
    let listenerDuringDispose = 0;
    let resolveDispose = (): void => {};
    const disposePromise = new Promise<void>((resolvePromise) => {
      resolveDispose = resolvePromise;
    });
    const fakeLaunch = {
      root: "/tmp/fake-launch",
      agentDir: "/tmp/fake-launch/agent",
      packageDir: "/tmp/fake-launch/package",
      dispose: async () => {
        listenerDuringDispose = process.listenerCount("SIGTERM");
        await disposePromise;
      },
    };
    const runPromise = runWithPrivateLaunch({
      createLaunch: async () => {
        return fakeLaunch;
      },
      run: async (_launch, shield) => {
        expect(process.listenerCount("SIGTERM")).toBe(beforeCount + 1);
        process.emit("SIGTERM", "SIGTERM");
        expect(shield.getSignal()).toBe("SIGTERM");
        return 143;
      },
    });
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 10);
    });
    expect(listenerDuringDispose).toBe(beforeCount + 1);
    resolveDispose();
    expect(await runPromise).toBe(143);
    expect(process.listenerCount("SIGTERM")).toBe(beforeCount);

    await expect(
      runWithPrivateLaunch({
        createLaunch: async () => {
          return {
            ...fakeLaunch,
            dispose: async () => {
              throw new Error("dispose failure");
            },
          };
        },
        run: async () => {
          throw new Error("primary launch failure");
        },
      }),
    ).rejects.toThrow("primary launch failure");
    expect(process.listenerCount("SIGTERM")).toBe(beforeCount);

    await expect(
      runWithPrivateLaunch({
        createLaunch: async () => {
          return {
            ...fakeLaunch,
            dispose: async () => {
              throw new Error("dispose-only failure");
            },
          };
        },
        run: async () => {
          return 0;
        },
      }),
    ).rejects.toThrow("dispose-only failure");
    expect(process.listenerCount("SIGTERM")).toBe(beforeCount);

    const root = await _makeTempDir("isolated-sig-setup-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    await mkdir(cwd, { recursive: true });
    const setupCode = await runIsolatedPi({
      home,
      cwd,
      env: { PATH: process.env["PATH"] },
      args: ["--mode", "json", "--print"],
      lockedModel: LOCKED_MODEL,
      writeModels: async (agentDir) => {
        await _writeFixedModels(agentDir);
        process.emit("SIGTERM", "SIGTERM");
      },
    });
    expect(setupCode).toBe(143);
    expect(await readdir(home)).toEqual([]);
    expect(process.listenerCount("SIGTERM")).toBe(beforeCount);
  });

  it("forwards signals and disposes private launch state when terminated", async () => {
    const { spawn } = await import("node:child_process");
    const root = await _makeTempDir("isolated-sig-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    const readyFile = join(root, "ready");
    await mkdir(cwd, { recursive: true });
    const extPath = join(root, "wait.mjs");
    await writeFile(
      extPath,
      `
      import { writeFileSync } from "node:fs";
      export default function (pi) {
        pi.on("session_start", () => {
          writeFileSync(${JSON.stringify(readyFile)}, "ok");
        });
      }
      `,
    );
    const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));
    const script = `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { runIsolatedPi } from ${JSON.stringify(indexPath)};
      const code = await runIsolatedPi({
        home: ${JSON.stringify(home)},
        cwd: ${JSON.stringify(cwd)},
        env: process.env,
        args: ["--mode", "rpc", "--no-session", "--extension", ${JSON.stringify(extPath)}],
        lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
        writeModels: async (agentDir) => {
          await writeFile(join(agentDir, "models.json"), JSON.stringify({
            providers: {
              ollama: {
                baseUrl: "http://localhost:11434/v1",
                api: "openai-completions",
                apiKey: "ollama",
                models: [{
                  id: "inkling-2-mini-128k",
                  name: "inkling-2-mini-128k",
                  input: ["text"],
                  contextWindow: 131072,
                  maxTokens: 32768,
                  compat: { maxTokensField: "max_tokens" },
                }],
              },
            },
          }), { flag: "wx", mode: 0o600 });
        },
        bird: {
          brand: ${JSON.stringify(BRAND)},
          packageDir: ${JSON.stringify(root)},
          version: "0.1.0",
          extensionPaths: [],
          lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
          isolation: {
            writeModels: async () => {},
            checkModel: async () => ({ available: true }),
          },
        },
      });
      process.exitCode = code;
    `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stopped = false;
    const deadlineMs = Date.now() + 15000;
    const waitForReady = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      if (Date.now() > deadlineMs) {
        throw new Error("Timed out waiting for readyFile.");
      }
      try {
        await readFile(readyFile, "utf8");
      } catch {
        await new Promise((resolvePromise) => {
          setTimeout(resolvePromise, 50);
        });
        await waitForReady();
      }
    };
    try {
      await Promise.race([
        waitForReady(),
        new Promise((_resolvePromise, reject) => {
          child.on("exit", (code, signal) => {
            stopped = true;
            reject(
              new Error(`wrapper exited early: code=${code} signal=${signal}`),
            );
          });
        }),
      ]);
      child.kill("SIGTERM");
      const result = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolvePromise) => {
        child.on("exit", (code, signal) => {
          resolvePromise({ code, signal });
        });
      });
      expect(result.code === 143 || result.signal === "SIGTERM").toBe(true);
      const homeEntries = await readdir(home);
      expect(homeEntries).toEqual([]);
    } finally {
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 20000);
});
