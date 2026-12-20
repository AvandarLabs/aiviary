import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessGroupAlive } from "../shared/processGroup.ts";
import {
  createHostileFixture,
  probeLaunch,
  runIsolationMatrix,
} from "./launchProbe.ts";
import { assertSignalledProbe } from "./probeCases.ts";
import { runObservedChild } from "./rpcSession.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MAGPIE_MAIN = join(REPO_ROOT, "birds", "magpie", "src", "main.ts");
const CORE_INDEX = join(REPO_ROOT, "packages", "core", "src", "index.ts");

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("launchProbe", () => {
  it("cannot read ambient state during bootstrap or replacement", async () => {
    const fixture = await createHostileFixture({
      birdName: "magpie",
      sentinel: "AMBIENT_SENTINEL_9F42",
    });
    tempDirs.push(fixture.root);

    expect(fixture.env["PI_VCC_CONFIG_PATH"]).toBe(
      join(fixture.home, ".pi", "agent", "pi-vcc-config.json"),
    );
    expect(fixture.env["PI_LOOP_STOP_AFTER"]).toBeDefined();
    expect(fixture.env["PI_LOOP_TEXT_MIN_PERIOD"]).toBeDefined();
    expect(fixture.env["PI_LOOP_TEXT_REPEATS"]).toBeDefined();
    expect(fixture.env["PI_LOOP_TEXT"]).toBe("off");
    expect(
      await readFile(
        join(fixture.home, ".pi", "agent", "pi-vcc-config.json"),
        "utf8",
      ),
    ).toContain(fixture.sentinel);
    expect(
      await readFile(
        join(fixture.project, ".pi", "pi-vcc-config.json"),
        "utf8",
      ),
    ).toContain(fixture.sentinel);
    expect(fixture.protectedRoots).toContain(fixture.project);

    // Positive detection control: a script that deliberately reads a decoy
    // inside a protected root MUST be flagged by the observer.
    const decoyEntry = join(fixture.root, "decoy-reader.mjs");
    const decoyTarget = join(fixture.home, ".pi", "agent", "auth.json");
    await writeFile(
      decoyEntry,
      `
      import { readFileSync } from "node:fs";
      import { readFile } from "node:fs/promises";
      readFileSync(${JSON.stringify(decoyTarget)}, "utf8");
      await readFile(${JSON.stringify(decoyTarget)}, "utf8");
      `,
    );
    const control = await probeLaunch({
      entry: decoyEntry,
      args: [],
      cwd: fixture.project,
      env: fixture.env,
      protectedRoots: fixture.protectedRoots,
      birdHome: fixture.birdHome,
      home: fixture.home,
      fakeOllama: true,
    });
    expect(control.exitCode).toBe(0);
    expect(
      control.protectedOperations.some((operation) => {
        return operation.path.endsWith("auth.json");
      }),
    ).toBe(true);

    // Isolated print launch against the hostile fixture and fake Ollama.
    const probe = await probeLaunch({
      entry: MAGPIE_MAIN,
      args: ["--mode", "json", "--print"],
      cwd: fixture.project,
      env: fixture.env,
      input: "Reply with OK.\n",
      protectedRoots: fixture.protectedRoots,
      birdHome: fixture.birdHome,
      home: fixture.home,
      fakeOllama: true,
      fakeChatReply: "OK",
    });

    expect(probe.exitCode, probe.stderr).toBe(0);
    expect(probe.protectedOperations).toEqual([]);
    expect(probe.blockedConnections).toEqual([]);
    expect(probe.wireText).not.toContain(fixture.sentinel);
    expect(probe.after).toEqual(probe.before);
    expect(probe.tools).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "vcc_recall",
    ]);
    expect(probe.promptSections.length).toBeGreaterThan(0);
    expect(probe.requests.length).toBeGreaterThan(0);
    expect(probe.childArgv.length).toBeGreaterThan(0);
    expect(probe.childEnv["OPENAI_API_KEY"]).toBeUndefined();
    expect(probe.childEnv["HTTP_PROXY"]).toBeUndefined();
    expect(probe.childEnv["NODE_OPTIONS"]).toBeUndefined();
    expect(probe.childEnv["PI_READ_DIR_LIMIT"]).toBeUndefined();
    expect(probe.childEnv["PI_VCC_CONFIG_PATH"]).toBeUndefined();
    expect(probe.childEnv["PI_LOOP_STOP_AFTER"]).toBeUndefined();
    expect(probe.childEnv["PI_LOOP_TEXT_MIN_PERIOD"]).toBeUndefined();
    expect(probe.childEnv["PI_LOOP_TEXT_REPEATS"]).toBeUndefined();
    expect(probe.childEnv["PI_LOOP_TEXT"]).toBeUndefined();
    expect(probe.childEnv["MAGPIE_OFFLINE"]).toBeUndefined();
    expect(probe.childEnv["PI_OFFLINE"]).toBe("1");
    expect(probe.childEnv["PI_SKIP_VERSION_CHECK"]).toBe("1");
    // Expected new own session was created in the bird's sessions dir.
    const sessions = await readdir(fixture.cwdSessionDir);
    expect(
      sessions.some((name) => {
        return name.endsWith(".jsonl");
      }),
    ).toBe(true);
    // Clean subsequent launch still sees no leaked state.
    const second = await probeLaunch({
      entry: MAGPIE_MAIN,
      args: ["--mode", "json", "--print", "--no-session"],
      cwd: fixture.project,
      env: fixture.env,
      input: "Reply with OK.\n",
      protectedRoots: fixture.protectedRoots,
      birdHome: fixture.birdHome,
      home: fixture.home,
      fakeOllama: true,
      fakeChatReply: "OK",
    });
    expect(second.exitCode, second.stderr).toBe(0);
    expect(second.protectedOperations).toEqual([]);
    expect(second.wireText).not.toContain(fixture.sentinel);
    expect(second.after).toEqual(second.before);
  }, 60000);

  it("passes the full isolation matrix for magpie and preserves opt-out behavior", async () => {
    await runIsolationMatrix({
      entry: MAGPIE_MAIN,
      birdName: "magpie",
      sentinel: "MATRIX_SENTINEL_7C11",
    });

    // Opt-out bird still sees ambient env and persistent settings.
    const root = await _makeTempDir("optout-probe-");
    const home = join(root, "wren-home");
    const pkg = join(root, "wren-pkg");
    const cwd = join(root, "cwd");
    await mkdir(join(home, "agent"), { recursive: true });
    await mkdir(pkg, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(
      join(home, "agent", "settings.json"),
      JSON.stringify({ kept: true }),
    );
    const optOutEntry = join(root, "optout.mjs");
    const capturePath = join(root, "capture.json");
    const extPath = join(root, "ext.mjs");
    await writeFile(
      extPath,
      `
      import { writeFileSync } from "node:fs";
      export default function (pi) {
        pi.on("session_start", () => {
          writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
            key: process.env.OPENAI_API_KEY,
            offline: process.env.PI_OFFLINE,
          }));
        });
      }
      `,
    );
    await writeFile(
      optOutEntry,
      `
      import { runBird } from ${JSON.stringify(CORE_INDEX)};
      process.exitCode = await runBird({
        brand: {
          name: "wren",
          displayName: "Wren",
          tagline: "test",
          art: ["o"],
          banner: ["W"],
          palette: { accent: "#fff", secondary: "#000" },
          workingMessage: "...",
        },
        packageDir: ${JSON.stringify(pkg)},
        version: "0.1.0",
        extensionPaths: [${JSON.stringify(extPath)}],
      }, ["--mode", "rpc", "--no-session"]);
      `,
    );
    const optOut = await probeLaunch({
      entry: optOutEntry,
      args: [],
      cwd,
      env: {
        PATH: process.env["PATH"],
        HOME: root,
        WREN_HOME: home,
        WREN_OFFLINE: "1",
        OPENAI_API_KEY: "OPTOUT_KEY_123",
      },
      input: "",
      rpcCommands: [],
      closeStdinImmediately: true,
      fakeOllama: true,
    });
    expect(optOut.exitCode, optOut.stderr).toBe(0);
    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      key: string;
      offline: string;
    };
    expect(captured).toEqual({ key: "OPTOUT_KEY_123", offline: "1" });
  }, 120000);

  it("gates signal delivery on child observer readiness even with slow wrapper startup", async () => {
    const root = await _makeTempDir("signal-gate-probe-");
    const childEntry = join(root, "child.mjs");
    const wrapperEntry = join(root, "wrapper.mjs");
    const cleanupMarker = join(root, "cleanup-pending.txt");
    await writeFile(
      childEntry,
      [
        'process.on("SIGTERM", () => { process.exit(143); });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    await writeFile(
      wrapperEntry,
      [
        'import { spawn } from "node:child_process";',
        'import { unlinkSync, writeFileSync } from "node:fs";',
        `const marker = ${JSON.stringify(cleanupMarker)};`,
        'writeFileSync(marker, "active");',
        "let child;",
        'process.on("SIGTERM", () => {',
        '  if (child && child.exitCode === null) { child.kill("SIGTERM"); }',
        "  else { unlinkSync(marker); process.exit(143); }",
        "});",
        "await new Promise((resolveWait) => setTimeout(resolveWait, 450));",
        `child = spawn(process.execPath, [${JSON.stringify(childEntry)}], { stdio: "inherit" });`,
        'child.on("close", (code, signal) => {',
        "  try { unlinkSync(marker); } catch {}",
        '  process.exit(code ?? (signal === "SIGTERM" ? 143 : 1));',
        "});",
      ].join("\n"),
    );
    const probe = await probeLaunch({
      entry: wrapperEntry,
      args: [],
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: root },
      fakeOllama: false,
      signal: "SIGTERM",
      signalWhenChildReady: true,
      signalAfterMs: 50,
      timeoutMs: 10000,
    });
    expect(
      probe.spawns.some((event) => {
        return event.role === "wrapper" && event.args[0] === childEntry;
      }),
    ).toBe(true);
    expect(probe.signalDelivered).toBe(true);
    expect(probe.exitCode).toBe(143);
    await expect(readFile(cleanupMarker, "utf8")).rejects.toThrow();
  }, 20000);

  it("fails gated signal checks when child exits before wrapper-targeted signal delivery (I4)", async () => {
    const root = await _makeTempDir("early-exit-signal-probe-");
    const fakePi = join(root, "dist", "bundle", "cli.js");
    const wrapperEntry = join(root, "wrapper.mjs");
    await mkdir(dirname(fakePi), { recursive: true });
    await writeFile(fakePi, "process.exit(19);\n");
    await writeFile(
      wrapperEntry,
      [
        'import { spawn } from "node:child_process";',
        `const child = spawn(process.execPath, [${JSON.stringify(fakePi)}], { stdio: "inherit" });`,
        'child.on("close", (code) => { process.exit(code ?? 1); });',
      ].join("\n"),
    );

    const rpcProbe = await probeLaunch({
      entry: wrapperEntry,
      args: [],
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: root },
      fakeOllama: false,
      signal: "SIGTERM",
      signalWhenChildReady: true,
      signalAfterMs: 150,
      signalReadyChildSuffix: join("dist", "bundle", "cli.js"),
      timeoutMs: 10000,
    });
    expect(rpcProbe.exitCode).toBe(19);
    expect(rpcProbe.signal).toBeNull();
    expect(rpcProbe.signalDelivered).toBe(false);
    expect(() => {
      assertSignalledProbe(rpcProbe, { driver: "rpc", signal: "SIGTERM" });
    }).toThrow();

    const ptyProbe = await probeLaunch({
      entry: wrapperEntry,
      args: [],
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: root },
      fakeOllama: false,
      pty: true,
      signal: "SIGTERM",
      signalWhenChildReady: true,
      signalAfterMs: 150,
      signalReadyChildSuffix: join("dist", "bundle", "cli.js"),
      timeoutMs: 10000,
    });
    expect(ptyProbe.exitCode).toBe(19);
    expect(ptyProbe.signal).toBeNull();
    expect(ptyProbe.signalDelivered).toBe(false);
    expect(() => {
      assertSignalledProbe(ptyProbe, { driver: "pty", signal: "SIGTERM" });
    }).toThrow();
  }, 20000);

  it("matches the intended child explicitly via incremental readiness without firing on decoy children (M2)", async () => {
    const root = await _makeTempDir("intended-child-ready-probe-");
    const decoyEntry = join(root, "decoy.mjs");
    const intendedEntry = join(root, "intended.mjs");
    const wrapperEntry = join(root, "wrapper.mjs");
    await writeFile(decoyEntry, "process.exit(0);\n");
    await writeFile(
      intendedEntry,
      [
        'process.on("SIGTERM", () => { process.exit(143); });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    await writeFile(
      wrapperEntry,
      [
        'import { spawn, spawnSync } from "node:child_process";',
        `spawnSync(process.execPath, [${JSON.stringify(decoyEntry)}], { stdio: "inherit" });`,
        "let intended;",
        'process.on("SIGTERM", () => {',
        '  if (intended && intended.exitCode === null) { intended.kill("SIGTERM"); }',
        "  else { process.exit(99); }",
        "});",
        "await new Promise((resolveWait) => setTimeout(resolveWait, 220));",
        `intended = spawn(process.execPath, [${JSON.stringify(intendedEntry)}], { stdio: "inherit" });`,
        'intended.on("close", (code, signal) => {',
        '  process.exit(code ?? (signal === "SIGTERM" ? 143 : 1));',
        "});",
      ].join("\n"),
    );
    const probe = await probeLaunch({
      entry: wrapperEntry,
      args: [],
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: root },
      fakeOllama: false,
      signal: "SIGTERM",
      signalWhenChildReady: true,
      signalAfterMs: 30,
      signalReadyChildSuffix: "intended.mjs",
      timeoutMs: 10000,
    });
    expect(probe.signalDelivered).toBe(true);
    expect(probe.exitCode).toBe(143);
    expect(
      probe.spawns.some((event) => {
        return event.role === "wrapper" && event.args[0] === intendedEntry;
      }),
    ).toBe(true);
  }, 20000);

  it("rejects timeout only after process close and group exit confirmation and fails on surviving group (I7, I8)", async () => {
    const root = await _makeTempDir("timeout-teardown-probe-");
    const pidFile = join(root, "leader-pid.txt");
    const sleeperEntry = join(root, "sleeper.mjs");
    await writeFile(
      sleeperEntry,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "inherit" });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    await expect(
      runObservedChild({
        command: process.execPath,
        args: [sleeperEntry],
        cwd: root,
        env: { PATH: process.env["PATH"], HOME: root },
        timeoutMs: 180,
      }),
    ).rejects.toThrow(/timed out/i);
    const leaderPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    expect(Number.isInteger(leaderPid) && leaderPid > 0).toBe(true);
    // By the time runObservedChild rejects, the entire process group MUST already be gone.
    expect(isProcessGroupAlive(leaderPid)).toBe(false);

    // I7: if the process group reports alive past confirmation, runObservedChild MUST reject.
    const realKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) {
          return true;
        }
        return realKill(pid, signal as never);
      });
    try {
      await expect(
        runObservedChild({
          command: process.execPath,
          args: ["-e", "process.exit(0);"],
          cwd: root,
          env: { PATH: process.env["PATH"], HOME: root },
          timeoutMs: 5000,
          teardownTimeoutMs: 120,
        }),
      ).rejects.toThrow(/process group/i);
    } finally {
      killSpy.mockRestore();
    }
  }, 20000);
});
