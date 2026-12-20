import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import { runOuter } from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  REPO_ROOT,
  RUN_ID,
  sendControl,
  writeHarborTrialOutputs,
} from "./outerTestHelpers.ts";

describe("outer cancellation edge cases and corrupt trial outputs", () => {
  it("cancels both container IDs on mismatched early cancel and blocks subsequent run", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    try {
      const { taskDir, instructionSha256 } = await createFakeTaskDir(
        tempRoot,
        slot.task,
      );
      const earlyCancelJobs = join(tempRoot, "jobs-early-cancel");
      await mkdir(earlyCancelJobs, { mode: 0o700 });
      const earlyCancelledIds: string[] = [];
      let postCancelRunDispatches = 0;
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: earlyCancelJobs,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          cancelSlot: async (containerId) => {
            earlyCancelledIds.push(containerId);
          },
          executeSlot: async () => {
            postCancelRunDispatches += 1;
            return makeFakeOuterSlotResult({ stopConfirmed: true });
          },
          runProcess: async (invocation) => {
            const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
            const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
            await sendControl(socketPath, {
              op: "setup",
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-bound",
            });
            const earlyCancel = await sendControl(socketPath, {
              op: "cancel",
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-mismatched",
            });
            expect(earlyCancel.accepted).toBe(false);
            const lateRun = await sendControl(socketPath, {
              op: "run",
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-bound",
              instructionSha256,
              startNs: String(process.hrtime.bigint()),
            });
            expect(lateRun.accepted).toBe(false);
            return { exitCode: 1, stdout: "", stderr: "cancelled" };
          },
        }),
      ).rejects.toThrow(/did not complete a validated supervisor dispatch/i);
      expect(earlyCancelledIds).toContain("ctr-bound");
      expect(earlyCancelledIds).toContain("ctr-mismatched");
      expect(postCancelRunDispatches).toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("serializes replay installation cleanly across concurrent run and cancel", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    try {
      const { taskDir, instructionSha256 } = await createFakeTaskDir(
        tempRoot,
        slot.task,
      );
      const cancelEdgeJobs = join(tempRoot, "jobs-cancel-edges");
      await mkdir(cancelEdgeJobs, { mode: 0o700 });
      const cancelledIds: string[] = [];
      let replayInstallCount = 0;
      let observedRelayPort: string | undefined;
      let observedRelayToken: string | undefined;
      let finishSlot: (() => void) | undefined;
      const slotHold = new Promise<void>((resolveHold) => {
        finishSlot = resolveHold;
      });
      await runOuter({
        slot,
        taskDir,
        jobs: cancelEdgeJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        verifierReplayBundleDir: join(tempRoot, "replay-bundle"),
        installVerifierReplay: async () => {
          replayInstallCount += 1;
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, 40);
          });
        },
        cancelSlot: async (containerId) => {
          cancelledIds.push(containerId);
        },
        executeSlot: async () => {
          await slotHold;
          return makeFakeOuterSlotResult({ stopConfirmed: true });
        },
        runProcess: async (invocation) => {
          observedRelayPort = invocation.env.MAGPIE_RELAY_PORT;
          observedRelayToken = invocation.env.MAGPIE_RELAY_TOKEN;
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-bound",
          };
          await sendControl(socketPath, { op: "setup", ...base });
          const runRequest = sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          const cancelRequest = sendControl(socketPath, {
            op: "cancel",
            ...base,
          });
          finishSlot?.();
          const [runReply, cancelReply] = await Promise.all([
            runRequest,
            cancelRequest,
          ]);
          expect(runReply.accepted).toBe(true);
          expect(cancelReply.accepted).toBe(true);
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: cancelEdgeJobs,
            jobName,
            taskName: slot.task,
            reward: "1",
            pytestSummary: "=== 2 passed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(observedRelayPort).toMatch(/^[0-9]+$/);
      expect(observedRelayToken).toMatch(/^[0-9a-f]{48}$/);
      expect(cancelledIds).toContain("ctr-bound");
      expect(replayInstallCount).toBe(1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves telemetry and marks grade incomplete when result.json is corrupt", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    try {
      const { taskDir, instruction } = await createFakeTaskDir(
        tempRoot,
        slot.task,
      );
      const corruptJobs = join(tempRoot, "jobs-corrupt-result");
      await mkdir(corruptJobs, { mode: 0o700 });
      const corruptRow = await runOuter({
        slot,
        taskDir,
        jobs: corruptJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeOuterSlotResult({ stopConfirmed: true });
        },
        runProcess: async (invocation) => {
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-corrupt",
          };
          await sendControl(socketPath, { op: "setup", ...base });
          await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256: sha256Hex(instruction),
            startNs: String(process.hrtime.bigint()),
          });
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          const trialDir = join(corruptJobs, jobName, `${slot.task}__crash01`);
          await mkdir(trialDir, { recursive: true, mode: 0o700 });
          await writeFile(join(trialDir, "result.json"), '{"truncated": ', {
            mode: 0o600,
          });
          return { exitCode: 1, stdout: "", stderr: "crash" };
        },
      });
      expect(corruptRow.valid).toBe(false);
      expect(corruptRow.grade.complete).toBe(false);
      expect(corruptRow.grade.reasonCodes).toContain("missing_reward");
      expect(corruptRow.execution.requests).toEqual({
        status: "observed",
        value: 2,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
