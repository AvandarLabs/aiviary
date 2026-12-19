import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHostileFixture,
  encodePiSessionCwd,
  probeLaunch,
  runIsolationMatrix,
} from "../launchProbe/launchProbe.ts";
import {
  assertUnoccupiedEvalHome,
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  runBarePi,
  validateTaskStdinBytes,
  writeBarePiModelsConfig,
} from "./barePi.ts";
import type { Arm } from "./barePi.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BARE_MAIN = join(
  REPO_ROOT,
  "scripts",
  "magpie-eval",
  "barePi",
  "main.ts",
);
const LEGACY_MAIN = join(REPO_ROOT, "birds", "magpie-legacy", "src", "main.ts");
const PI_CLI_LINK = join(
  REPO_ROOT,
  "packages",
  "core",
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const real = await realpath(raw);
  tempDirs.push(real);
  return real;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("buildArmArgv and evaluation helpers", () => {
  it("resolves exact container argv and sterile environments for A and B", () => {
    const arms: Arm[] = ["bare-pi", "magpie-legacy"];
    expect(arms).toHaveLength(2);
    expect(buildArmArgv("bare-pi")).toEqual([
      EVAL_NODE_PATH,
      "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts",
    ]);
    expect(buildArmArgv("magpie-legacy")).toEqual([
      EVAL_NODE_PATH,
      "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
      "--mode",
      "json",
      "--print",
    ]);
    expect(() => {
      return buildArmArgv("magpie" as Arm);
    }).toThrow();

    const envA = buildSterileArmEnv({ arm: "bare-pi" });
    expect(envA["TZ"]).toBe("UTC");
    expect(envA["LANG"]).toBe("C.UTF-8");
    expect(envA["MAGPIE_LEGACY_HOME"]).toBeUndefined();
    expect(envA["OPENAI_API_KEY"]).toBeUndefined();
    expect(envA["MAGPIE_EVAL_HOME"]).toBeUndefined();

    const envB = buildSterileArmEnv({ arm: "magpie-legacy" });
    expect(envB["TZ"]).toBe("UTC");
    expect(envB["LANG"]).toBe("C.UTF-8");
    expect(envB["MAGPIE_LEGACY_HOME"]).toBe(EVAL_HOME_DIR);
    expect(envB["MAGPIE_HOME"]).toBeUndefined();
    expect(envB["OPENAI_API_KEY"]).toBeUndefined();
  });

  it("writes an independent exclusive Ollama-only models.json", async () => {
    const dir = await _makeTempDir("bare-models-");
    await writeBarePiModelsConfig(dir);
    const parsed = JSON.parse(
      await readFile(join(dir, "models.json"), "utf8"),
    ) as unknown;
    expect(parsed).toEqual({
      providers: {
        ollama: {
          baseUrl: "http://localhost:11434/v1",
          api: "openai-completions",
          apiKey: "ollama",
          models: [
            {
              id: "inkling-2-mini-128k",
              name: "inkling-2-mini-128k",
              input: ["text"],
              contextWindow: 131072,
              maxTokens: 32768,
              compat: { maxTokensField: "max_tokens" },
            },
          ],
        },
      },
    });
    await expect(writeBarePiModelsConfig(dir)).rejects.toThrow();
  });

  it("rejects occupied evaluation homes and invalid task stdin bytes", async () => {
    const emptyHome = await _makeTempDir("bare-empty-");
    await assertUnoccupiedEvalHome(emptyHome);
    await assertUnoccupiedEvalHome(join(emptyHome, "fresh-subdir"));

    await mkdir(join(emptyHome, "launch", "package"), { recursive: true });
    await expect(assertUnoccupiedEvalHome(emptyHome)).rejects.toThrow();

    const sessionHome = await _makeTempDir("bare-sess-");
    await mkdir(join(sessionHome, "agent", "sessions"), { recursive: true });
    await expect(assertUnoccupiedEvalHome(sessionHome)).rejects.toThrow();

    const realAncestor = await _makeTempDir("bare-real-anc-");
    const linkParent = await _makeTempDir("bare-link-parent-");
    const linkAncestor = join(linkParent, "alias");
    await symlink(realAncestor, linkAncestor);
    await expect(
      assertUnoccupiedEvalHome(join(linkAncestor, "child", "home")),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(realAncestor)).toEqual([]);

    expect(
      validateTaskStdinBytes(Buffer.from("Fix the bug.\n", "utf8")).toString(
        "utf8",
      ),
    ).toBe("Fix the bug.\n");
    expect(
      validateTaskStdinBytes(Buffer.alloc(1024 * 1024, 0x61)),
    ).toHaveLength(1024 * 1024);
    expect(() => {
      return validateTaskStdinBytes(Buffer.from("", "utf8"));
    }).toThrow();
    expect(() => {
      return validateTaskStdinBytes(Buffer.from("   \n\t\r  ", "utf8"));
    }).toThrow(/whitespace/i);
    expect(() => {
      return validateTaskStdinBytes(Buffer.alloc(1024 * 1024 + 1, 0x61));
    }).toThrow(/1 MiB/i);
    expect(() => {
      return validateTaskStdinBytes(Buffer.from([0x61, 0x00, 0x62]));
    }).toThrow();
    expect(() => {
      return validateTaskStdinBytes(Buffer.from([0xff, 0xfe]));
    }).toThrow();
  });

  it("rejects invalid piped stdin in main.ts before spawning pi", async () => {
    const root = await _makeTempDir("bare-stdin-");
    const cwd = join(root, "app");
    await mkdir(cwd, { recursive: true });
    const badInputs: Array<{ label: string; bytes: Buffer }> = [
      { label: "empty", bytes: Buffer.alloc(0) },
      { label: "whitespace", bytes: Buffer.from("   \n\t ") },
      { label: "oversized", bytes: Buffer.alloc(1024 * 1024 + 1, 0x61) },
      { label: "nul", bytes: Buffer.from([0x61, 0x00, 0x62]) },
      { label: "invalid-utf8", bytes: Buffer.from([0xff, 0xfe]) },
    ];
    await Promise.all(
      badInputs.map(async ({ label, bytes }) => {
        const evalHome = join(root, `home-${label}`);
        const result = spawnSync(process.execPath, [BARE_MAIN], {
          cwd,
          env: {
            PATH: EVAL_PATH,
            HOME: "/nonexistent",
            MAGPIE_EVAL_HOME: evalHome,
          },
          input: bytes,
          timeout: 10000,
        });
        expect(result.status, `${label} should fail`).toBe(1);
        expect(
          await readdir(evalHome).catch(() => {
            return [];
          }),
        ).toEqual([]);
      }),
    );
  });
});

describe("runBarePi and barePi wrapper", () => {
  it("runs stock tools from the verified bin only", async () => {
    const fixture = await createHostileFixture({
      birdName: "magpie",
      sentinel: "BARE_SENTINEL_4E91",
    });
    tempDirs.push(fixture.root);
    const decoyBinDir = join(fixture.root, "decoy-bin");
    const decoyMarker = join(fixture.root, "decoy-called");
    await mkdir(decoyBinDir, { recursive: true });
    const decoyPi = join(decoyBinDir, "pi");
    await writeFile(
      decoyPi,
      `#!/bin/sh\necho called > ${JSON.stringify(decoyMarker)}\nexit 99\n`,
    );
    await chmod(decoyPi, 0o755);

    const evalHomeA = join(fixture.root, "eval-home-a");
    const evalHomeB = join(fixture.root, "eval-home-b");
    const hostileEnv = {
      ...fixture.env,
      PATH: `${decoyBinDir}:${fixture.env["PATH"]}`,
      MAGPIE_EVAL_HOME: evalHomeA,
      PI_PACKAGE_DIR: join(fixture.root, "corrupt-pi-pkg"),
      PI_CODING_AGENT_DIR: join(fixture.home, ".pi", "agent"),
      PI_CODING_AGENT_SESSION_DIR: join(
        fixture.home,
        ".pi",
        "agent",
        "sessions",
      ),
    };

    const probeA = await probeLaunch({
      entry: BARE_MAIN,
      args: [],
      cwd: fixture.project,
      env: hostileEnv,
      input: "Reply with OK.\n",
      protectedRoots: fixture.protectedRoots,
      birdHome: evalHomeA,
      home: fixture.home,
    });

    expect(probeA.exitCode, probeA.stderr).toBe(0);
    expect(probeA.protectedOperations).toEqual([]);
    expect(probeA.blockedConnections).toEqual([]);
    expect(probeA.after).toEqual(probeA.before);
    expect(probeA.wireText).not.toContain(fixture.sentinel);

    const toolNames = probeA.tools;
    expect(toolNames).toEqual(["read", "bash", "edit", "write"]);
    const extensionPaths = probeA.childArgv.flatMap((arg, index) => {
      return arg === "--extension" || arg === "-e"
        ? [probeA.childArgv[index + 1] ?? ""]
        : [];
    });
    expect(extensionPaths).toEqual([]);
    expect(probeA.childArgv).not.toContain("--append-system-prompt");
    expect(probeA.childArgv).not.toContain("--theme");
    expect(probeA.childArgv).not.toContain("--use-theme");
    expect(probeA.childEnv["AIVIARY_BRAND"]).toBeUndefined();
    expect(probeA.childEnv["AIVIARY_BIRD_VERSION"]).toBeUndefined();
    expect(probeA.childEnv["PI_PACKAGE_DIR"]).toBe(
      join(evalHomeA, "launch", "package"),
    );
    expect(probeA.childEnv["PATH"]).toBe(EVAL_PATH);

    const realNode = await realpath(process.execPath);
    const realPiBin = await realpath(PI_CLI_LINK);
    const sessionsA = join(
      evalHomeA,
      "agent",
      "sessions",
      encodePiSessionCwd(fixture.project),
    );
    expect(probeA.childArgv).toEqual([
      realNode,
      realPiBin,
      "--offline",
      "--no-approve",
      "--no-skills",
      "--no-extensions",
      "--no-mcp",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--model",
      "ollama/inkling-2-mini-128k",
      "--models",
      "ollama/inkling-2-mini-128k",
      "--session-dir",
      sessionsA,
      "--mode",
      "json",
      "--print",
    ]);

    const spawnedDecoy = probeA.spawns.some((ev) => {
      return ev.command === decoyPi || ev.command === "pi";
    });
    expect(spawnedDecoy).toBe(false);
    await expect(readFile(decoyMarker)).rejects.toThrow();

    // Real session file created for arm A.
    const filesA = await readdir(sessionsA);
    expect(
      filesA.some((name) => {
        return name.endsWith(".jsonl");
      }),
    ).toBe(true);

    // Retry using the now-occupied home fails without spawning pi.
    const retryA = await probeLaunch({
      entry: BARE_MAIN,
      args: [],
      cwd: fixture.project,
      env: hostileEnv,
      input: "Reply with OK.\n",
      birdHome: evalHomeA,
      home: fixture.home,
    });
    expect(retryA.exitCode).toBe(1);
    expect(retryA.childArgv).toEqual([]);

    // Reject every argument passed to the bare wrapper.
    const rejectedCases = [
      ["--help"],
      ["--mode", "json", "--print"],
      ["--no-session"],
      ["--"],
      ["prompt"],
    ];
    const rejectedCodes = await Promise.all(
      rejectedCases.map((badArgs) => {
        return runBarePi(badArgs);
      }),
    );
    expect(rejectedCodes).toEqual([1, 1, 1, 1, 1]);

    // Real session file created for arm B (magpie-legacy) in its own fresh home.
    const probeB = await probeLaunch({
      entry: LEGACY_MAIN,
      args: ["--mode", "json", "--print"],
      cwd: fixture.project,
      env: { ...fixture.env, MAGPIE_LEGACY_HOME: evalHomeB },
      input: "Reply with OK.\n",
      protectedRoots: [...fixture.protectedRoots, evalHomeA],
      birdHome: evalHomeB,
      home: fixture.home,
    });
    expect(probeB.exitCode, probeB.stderr).toBe(0);
    expect(probeB.protectedOperations).toEqual([]);
    const sessionsB = join(
      evalHomeB,
      "agent",
      "sessions",
      encodePiSessionCwd(fixture.project),
    );
    expect(
      (await readdir(sessionsB)).some((name) => {
        return name.endsWith(".jsonl");
      }),
    ).toBe(true);

    // Corrupt pi bin fails verification before spawn.
    const tamperPreload = join(fixture.root, "tamper.mjs");
    await writeFile(
      tamperPreload,
      `
      import fsPromises from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const origOpen = fsPromises.open;
      fsPromises.open = async function (target, ...rest) {
        const handle = await origOpen.call(this, target, ...rest);
        if (String(target).endsWith("dist/bundle/cli.js")) {
          const origReadFile = handle.readFile.bind(handle);
          handle.readFile = async (...args) => {
            const buf = await origReadFile(...args);
            const copy = Buffer.from(buf);
            copy[0] ^= 0xff;
            return copy;
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      `,
    );
    const corruptHome = join(fixture.root, "eval-home-corrupt");
    const corruptResult = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(tamperPreload).href, BARE_MAIN],
      {
        cwd: fixture.project,
        env: {
          PATH: process.env["PATH"],
          HOME: "/nonexistent",
          MAGPIE_EVAL_HOME: corruptHome,
        },
        input: "Reply with OK.\n",
        encoding: "utf8",
        timeout: 15000,
      },
    );
    expect(corruptResult.status).toBe(1);
    expect(corruptResult.stderr).toMatch(/digest mismatch/i);
  }, 60000);

  it("ignores ambient PATH in main.ts and always passes EVAL_PATH", async () => {
    const root = await _makeTempDir("bare-path-");
    const evalHome = join(root, "eval-home");
    const cwd = join(root, "app");
    await mkdir(cwd, { recursive: true });
    const probe = await probeLaunch({
      entry: BARE_MAIN,
      args: [],
      cwd,
      env: {
        PATH: "/ambient/evil/bin:/another/custom/dir",
        HOME: "/nonexistent",
        MAGPIE_EVAL_HOME: evalHome,
      },
      input: "Reply with OK.\n",
      birdHome: evalHome,
    });
    expect(probe.exitCode, probe.stderr).toBe(0);
    expect(probe.childEnv["PATH"]).toBe(EVAL_PATH);
  }, 20000);

  it("passes the full Task 6 isolation matrix for magpie-legacy (arm B)", async () => {
    await runIsolationMatrix({
      entry: LEGACY_MAIN,
      birdName: "magpie-legacy",
      sentinel: "LEGACY_MATRIX_SENTINEL_2B88",
    });
  }, 120000);
});
