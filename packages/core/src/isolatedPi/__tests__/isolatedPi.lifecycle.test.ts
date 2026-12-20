import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BirdBrand } from "../../brand/brand.ts";
import { runIsolatedPi } from "../../index.ts";
import { runWithPrivateLaunch } from "../isolatedPi.ts";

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

describe("runIsolatedPi lifecycle and confinement", () => {
  it("rejects foreign --session path before launch and cleans up private launch state", async () => {
    const root = await _makeTempDir("isolated-cfg-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    await mkdir(cwd, { recursive: true });
    // Sanity check: invalid target session path fails before launch and cleans
    // up.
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
    const indexPath = fileURLToPath(new URL("../../index.ts", import.meta.url));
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
