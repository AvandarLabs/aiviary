import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { spawnArmControlChild } from "../../calibration/l2ControlProcess.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli.ts";
import {
  ensureProcessGroupExited,
  isProcessGroupAlive,
} from "../processGroup.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const PROCESS_GROUP_HREF = pathToFileURL(
  resolve(THIS_DIR, "..", "processGroup.ts"),
).href;
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

describe("processGroup termination, timer liveness, and failure propagation", () => {
  it("keeps cleanup poll timer referenced across top-level await until KILL confirms exit (I6)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "pg-tla-"));
    const childPidFile = join(tempRoot, "grandchild.pid");
    const driverScript = join(tempRoot, "standalone-checker.mjs");
    await writeFile(
      driverScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `import { ensureProcessGroupExited } from ${JSON.stringify(PROCESS_GROUP_HREF)};`,
        `const pidFile = ${JSON.stringify(childPidFile)};`,
        'const leader = spawn(process.execPath, ["-e", `',
        '  const { spawn } = require("node:child_process");',
        '  const { writeFileSync } = require("node:fs");',
        '  const grandchild = spawn(process.execPath, ["-e", "process.on(\\\'SIGTERM\\\', () => {}); setTimeout(() => process.exit(0), 10000); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        "  writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));",
        "  process.exit(0);",
        '`], { stdio: ["ignore", "pipe", "pipe"], detached: true });',
        'await new Promise((resolveClose) => { leader.once("close", resolveClose); });',
        "const exited = await ensureProcessGroupExited(leader, { graceMs: 80, killConfirmMs: 500 });",
        'process.stdout.write(JSON.stringify({ exited }) + "\\n");',
      ].join("\n"),
    );
    try {
      const { stdout } = await execFileAsync(process.execPath, [driverScript], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(JSON.parse(stdout.trim())).toEqual({ exited: true });
      const grandchildPid = Number.parseInt(
        await readFile(childPidFile, "utf8"),
        10,
      );
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      expect(isProcessGroupAlive(grandchildPid)).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("reserves a dedicated post-KILL confirmation window even when graceMs equals timeoutMs (I7)", async () => {
    const fakeChild = {
      pid: 999_991,
      kill: () => {
        return true;
      },
    } as unknown as ChildProcess;
    let killSentAt: number | undefined;
    const realKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid !== -999_991) {
          return realKill(pid, signal as never);
        }
        if (signal === "SIGKILL") {
          killSentAt = Date.now();
          return true;
        }
        if (signal === "SIGTERM") {
          return true;
        }
        if (
          signal === 0 &&
          killSentAt !== undefined &&
          Date.now() - killSentAt >= 60
        ) {
          const error = new Error("ESRCH") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        }
        return true;
      });
    try {
      const exited = await ensureProcessGroupExited(fakeChild, {
        graceMs: 120,
        timeoutMs: 120,
      });
      expect(killSentAt).toBeDefined();
      expect(exited).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("propagates surviving process-group cleanup failures from smevalsCli and l2ControlProcess (I7)", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "pg-propagate-"));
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
        spawnNativeProcess({
          command: process.execPath,
          argv: ["-e", "process.exit(0);"],
          cwd: tempRoot,
          env: { PATH: process.env["PATH"] ?? "" },
          cleanupGraceMs: 40,
          cleanupKillConfirmMs: 60,
        }),
      ).rejects.toThrow(/process group/i);

      await expect(
        spawnArmControlChild({
          arm: "bare-pi",
          root: REPO_ROOT,
          probeDir: tempRoot,
          homeDir: join(tempRoot, "home"),
          cwd: tempRoot,
          relayUrl: new URL("http://127.0.0.1:11434"),
          prompt: "",
          timeoutMs: 5_000,
          maxStdoutBytes: 1024,
          cleanupGraceMs: 40,
          cleanupKillConfirmMs: 60,
        }),
      ).rejects.toThrow(/process group/i);
    } finally {
      killSpy.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
