import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessGroupAlive } from "../../shared/processGroupUtils/processGroupUtils.ts";
import { probeLaunch } from "../launchProbe.ts";
import { assertSignalledProbe } from "../probeCases.ts";
import { runObservedChild } from "../rpcSession/rpcSession.ts";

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

describe("launchProbe signal gating and timeout teardown", () => {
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
      assertSignalledProbe({
        probe: rpcProbe,
        driver: "rpc",
        signal: "SIGTERM",
      });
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
      assertSignalledProbe({
        probe: ptyProbe,
        driver: "pty",
        signal: "SIGTERM",
      });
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

  it("rejects on timeout only after the child process group has exited (I8)", async () => {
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
    // By the time runObservedChild rejects, the entire process group MUST
    // already be gone.
    expect(isProcessGroupAlive(leaderPid)).toBe(false);
  }, 20000);

  it("rejects when the child process group remains alive past teardown confirmation (I7)", async () => {
    const root = await _makeTempDir("surviving-group-probe-");
    // I7: if the process group reports alive past confirmation,
    // runObservedChild MUST reject.
    const realKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) {
          return true;
        }
        return realKill(pid, signal);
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
