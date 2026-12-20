import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Attempt } from "../../evidence/schemas.ts";
import type { Slot } from "../../schedule/schedule.ts";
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
} from "./outerTestHelpers.ts";

async function runRewardCase(options: {
  tempRoot: string;
  slot: Readonly<Slot>;
  taskDir: string;
  instructionSha256: string;
  name: string;
  rewardTxt: string;
  pytestStdout: string;
  ctrf?: Record<string, unknown>;
  resultJson: Record<string, unknown>;
}): Promise<Attempt> {
  const jobsDir = join(options.tempRoot, `jobs-${options.name}`);
  await mkdir(jobsDir, { mode: 0o700 });
  return runOuter({
    slot: options.slot,
    taskDir: options.taskDir,
    jobs: jobsDir,
    campaignId: RUN_ID,
    configId: CONFIG_ID,
    repoRoot: REPO_ROOT,
    executeSlot: async () => {
      return makeFakeOuterSlotResult();
    },
    runProcess: async (invocation) => {
      const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
      const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
      const base = {
        token,
        arm: options.slot.arm,
        model: options.slot.model,
        containerId: `ctr-reconcile-${options.name}`,
      };
      await sendControl(socketPath, { op: "setup", ...base });
      await sendControl(socketPath, {
        op: "run",
        ...base,
        instructionSha256: options.instructionSha256,
        startNs: String(process.hrtime.bigint()),
      });
      const jobName =
        invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
      const trialDir = join(jobsDir, jobName, `${options.slot.task}__trial01`);
      await mkdir(join(trialDir, "verifier"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(trialDir, "verifier", "reward.txt"),
        options.rewardTxt,
        { mode: 0o600 },
      );
      await writeFile(
        join(trialDir, "verifier", "test-stdout.txt"),
        options.pytestStdout,
        { mode: 0o600 },
      );
      if (options.ctrf !== undefined) {
        await writeFile(
          join(trialDir, "verifier", "ctrf.json"),
          JSON.stringify(options.ctrf),
          { mode: 0o600 },
        );
      }
      await writeFile(
        join(trialDir, "result.json"),
        JSON.stringify(options.resultJson),
        { mode: 0o600 },
      );
      return { exitCode: 0, signal: null, stdout: "", stderr: "" };
    },
  });
}

function makeBaseResult(slot: Readonly<Slot>): Record<string, unknown> {
  return {
    id: "trial-0001",
    task_name: slot.task,
    trial_name: `${slot.task}__trial01`,
    finished_at: "2026-12-19T20:30:08.284721+00:00",
    agent_info: { name: "magpie-harbor", version: "0.1.0" },
    config: {
      agent: { model_name: slot.model, kwargs: { arm: slot.arm } },
    },
    verifier_result: { rewards: { reward: 1 } },
    exception_info: null,
  };
}

describe("outer trial timestamp, exception_info, and binary reward coherence", () => {
  it("requires explicit exception_info and valid ISO finish timestamp", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const common = { tempRoot, slot, taskDir, instructionSha256 };
    try {
      const okRow = await runRewardCase({
        ...common,
        name: "valid-offset",
        rewardTxt: "1\n",
        pytestStdout: "=== 3 passed in 0.20s ===\n",
        resultJson: makeBaseResult(slot),
      });
      expect(okRow.valid).toBe(true);
      expect(okRow.grade.complete).toBe(true);
      expect(okRow.grade.outcome).toBe("pass");

      const noExceptionKey = makeBaseResult(slot);
      delete noExceptionKey.exception_info;
      const missingExceptionRow = await runRewardCase({
        ...common,
        name: "missing-exc-key",
        rewardTxt: "1\n",
        pytestStdout: "=== 3 passed in 0.20s ===\n",
        resultJson: noExceptionKey,
      });
      expect(missingExceptionRow.valid).toBe(false);
      expect(missingExceptionRow.grade.complete).toBe(false);
      expect(missingExceptionRow.grade.outcome).toBe("fault");
      expect(missingExceptionRow.grade.reward).toBeNull();

      const badTimestampRow = await runRewardCase({
        ...common,
        name: "invalid-ts",
        rewardTxt: "1\n",
        pytestStdout: "=== 3 passed in 0.20s ===\n",
        resultJson: {
          ...makeBaseResult(slot),
          finished_at: "not-a-timestamp",
        },
      });
      expect(badTimestampRow.valid).toBe(false);
      expect(badTimestampRow.grade.complete).toBe(false);
      expect(badTimestampRow.grade.outcome).toBe("fault");
      expect(badTimestampRow.grade.reward).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("faults on inconsistent binary reward vs pytest/CTRF counts and accepts coherent losses", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const common = { tempRoot, slot, taskDir, instructionSha256 };
    try {
      const reward1WithFailures = await runRewardCase({
        ...common,
        name: "reward1-failed-tests",
        rewardTxt: "1\n",
        pytestStdout: "=== 2 passed, 1 failed in 0.20s ===\n",
        resultJson: makeBaseResult(slot),
      });
      expect(reward1WithFailures.valid).toBe(false);
      expect(reward1WithFailures.grade.outcome).toBe("fault");
      expect(reward1WithFailures.grade.reasonCodes).toContain("grader_failed");

      const reward0AllPassed = await runRewardCase({
        ...common,
        name: "reward0-all-passed",
        rewardTxt: "0\n",
        pytestStdout: "=== 3 passed in 0.20s ===\n",
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(reward0AllPassed.valid).toBe(false);
      expect(reward0AllPassed.grade.outcome).toBe("fault");
      expect(reward0AllPassed.grade.reasonCodes).toContain("grader_failed");

      const fractionalReward = await runRewardCase({
        ...common,
        name: "fractional-reward",
        rewardTxt: "0.5\n",
        pytestStdout: "=== 1 passed, 1 failed in 0.20s ===\n",
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0.5 } },
        },
      });
      expect(fractionalReward.valid).toBe(false);
      expect(fractionalReward.grade.outcome).toBe("fault");
      expect(fractionalReward.grade.reasonCodes).toContain("grader_failed");

      const incoherentCtrf = await runRewardCase({
        ...common,
        name: "incoherent-ctrf",
        rewardTxt: "0\n",
        pytestStdout: "",
        ctrf: { results: { summary: { tests: 2, passed: 2, failed: 1 } } },
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(incoherentCtrf.valid).toBe(false);
      expect(incoherentCtrf.grade.outcome).toBe("fault");
      expect(incoherentCtrf.grade.reasonCodes).toContain("grader_failed");

      const ctrfVsPytestConflict = await runRewardCase({
        ...common,
        name: "ctrf-vs-pytest-conflict",
        rewardTxt: "1\n",
        pytestStdout: "=== 2 passed, 1 failed in 0.20s ===\n",
        ctrf: { results: { summary: { tests: 3, passed: 3, failed: 0 } } },
        resultJson: makeBaseResult(slot),
      });
      expect(ctrfVsPytestConflict.valid).toBe(false);
      expect(ctrfVsPytestConflict.grade.outcome).toBe("fault");
      expect(ctrfVsPytestConflict.grade.reasonCodes).toContain("grader_failed");

      const underCountedCtrf = await runRewardCase({
        ...common,
        name: "under-counted-ctrf",
        rewardTxt: "0\n",
        pytestStdout: "",
        ctrf: { results: { summary: { tests: 3, passed: 0, failed: 0 } } },
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(underCountedCtrf.valid).toBe(false);
      expect(underCountedCtrf.grade.outcome).toBe("fault");
      expect(underCountedCtrf.grade.reasonCodes).toContain("grader_failed");

      const skipsOnlyReward0 = await runRewardCase({
        ...common,
        name: "skips-only-reward0",
        rewardTxt: "0\n",
        pytestStdout: "=== 2 passed, 1 skipped in 0.20s ===\n",
        ctrf: {
          results: {
            summary: { tests: 3, passed: 2, failed: 0, skipped: 1 },
          },
        },
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(skipsOnlyReward0.valid).toBe(false);
      expect(skipsOnlyReward0.grade.outcome).toBe("fault");
      expect(skipsOnlyReward0.grade.reasonCodes).toContain("grader_failed");

      const agreedSkipFail = await runRewardCase({
        ...common,
        name: "agreed-skip-fail",
        rewardTxt: "0\n",
        pytestStdout: "=== 1 passed, 1 failed, 1 skipped in 0.20s ===\n",
        ctrf: {
          results: {
            summary: { tests: 3, passed: 1, failed: 1, skipped: 1 },
          },
        },
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(agreedSkipFail.valid).toBe(true);
      expect(agreedSkipFail.grade.complete).toBe(true);
      expect(agreedSkipFail.grade.outcome).toBe("fail");
      expect(agreedSkipFail.grade.reward).toBe(0);

      const agreedErrorFail = await runRewardCase({
        ...common,
        name: "agreed-error-fail",
        rewardTxt: "0\n",
        pytestStdout: "=== 2 passed, 1 error in 0.20s ===\n",
        ctrf: { results: { summary: { tests: 3, passed: 2, failed: 1 } } },
        resultJson: {
          ...makeBaseResult(slot),
          verifier_result: { rewards: { reward: 0 } },
        },
      });
      expect(agreedErrorFail.valid).toBe(true);
      expect(agreedErrorFail.grade.complete).toBe(true);
      expect(agreedErrorFail.grade.outcome).toBe("fail");
      expect(agreedErrorFail.grade.reward).toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
