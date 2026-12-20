import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import { runOuter, spawnHarborProcess } from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  REPO_ROOT,
  RUN_ID,
  sendControl,
} from "./outerTestHelpers.ts";

async function pollPidFile(
  pidFile: string,
  deadlineMs: number,
): Promise<number> {
  try {
    const raw = (await readFile(pidFile, "utf8")).trim();
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  } catch {
    // Wait until descendant writes its PID file.
  }
  if (Date.now() >= deadlineMs) {
    throw new Error("Timed out waiting for descendant PID file.");
  }
  await new Promise((resolvePromise) => {
    setTimeout(resolvePromise, 15);
  });
  return pollPidFile(pidFile, deadlineMs);
}

describe("outer native process-group termination and idempotent teardown", () => {
  it("terminates the full native process group before confirmation and fails closed if creators remain", async () => {
    const tempRoot = await createOuterTempRoot();
    try {
      const childPidFile = join(tempRoot, "child.pid");
      const lateMarkerFile = join(tempRoot, "late-child-ran.txt");
      const childScript = [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
        `setTimeout(() => { fs.writeFileSync(${JSON.stringify(lateMarkerFile)}, "late"); }, 350);`,
      ].join(" ");
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        `spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore" });`,
        "setTimeout(() => {}, 5000);",
      ].join(" ");

      const abortController = new AbortController();
      const processPromise = spawnHarborProcess(
        {
          command: process.execPath,
          argv: ["-e", parentScript],
          cwd: tempRoot,
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
          signal: abortController.signal,
        },
        { abortKillGraceMs: 80, groupExitTimeoutMs: 2_000 },
      );

      const childPid = await pollPidFile(childPidFile, Date.now() + 2_000);
      abortController.abort(new Error("abort-process-group"));
      const processResult = await processPromise;
      expect(processResult.creatorsStopped).toBe(true);

      let descendantAlive = true;
      try {
        process.kill(childPid, 0);
      } catch (error: unknown) {
        if (getErrorCode(error) === "ESRCH") {
          descendantAlive = false;
        }
      }
      expect(descendantAlive).toBe(false);

      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 400);
      });
      await expect(readFile(lateMarkerFile, "utf8")).rejects.toThrow();

      const slot = firstOuterSlot();
      const { taskDir } = await createFakeTaskDir(tempRoot, slot.task);
      const unconfirmedJobs = join(tempRoot, "jobs-unconfirmed-creators");
      await mkdir(unconfirmedJobs, { mode: 0o700 });
      let registeredTeardown: (() => Promise<void>) | undefined;
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: unconfirmedJobs,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          executeSlot: async () => {
            return makeFakeOuterSlotResult();
          },
          onTeardownRegistered: (teardown) => {
            registeredTeardown = teardown;
          },
          confirmOuterProjectDeleted: async () => {},
          runProcess: async () => {
            return {
              exitCode: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
              creatorsStopped: false,
            };
          },
        }),
      ).rejects.toThrow();
      await expect(registeredTeardown!()).rejects.toThrow(/stop_unconfirmed/i);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("shares one idempotent teardown so confirmed deletion settles cleanly when stop rejects for deleted target", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir } = await createFakeTaskDir(tempRoot, slot.task);
    const jobsDir = join(tempRoot, "jobs-shared-teardown");
    await mkdir(jobsDir, { mode: 0o700 });
    let registeredTeardown: (() => Promise<void>) | undefined;
    let projectDeleted = false;
    let confirmCalls = 0;
    let cancelCalls = 0;
    try {
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: jobsDir,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          executeSlot: async () => {
            return makeFakeOuterSlotResult();
          },
          onTeardownRegistered: (teardown) => {
            registeredTeardown = teardown;
          },
          confirmOuterProjectDeleted: async () => {
            confirmCalls += 1;
            projectDeleted = true;
          },
          cancelSlot: async (containerId) => {
            cancelCalls += 1;
            if (projectDeleted) {
              throw new Error(`No such container: ${containerId}`);
            }
            throw new Error(`No such container: ${containerId}`);
          },
          runProcess: async (invocation) => {
            const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
            const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
            const setupReply = await sendControl(socketPath, {
              op: "setup",
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-deleted-target",
            });
            expect(setupReply.accepted).toBe(true);
            projectDeleted = true;
            return { exitCode: 1, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/validated supervisor dispatch/i);

      expect(registeredTeardown).toBeDefined();
      await expect(registeredTeardown!()).resolves.toBeUndefined();
      await expect(registeredTeardown!()).resolves.toBeUndefined();
      expect(confirmCalls).toBe(1);
      expect(cancelCalls).toBeLessThanOrEqual(1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
