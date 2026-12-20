import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTEMPT_SCHEMA } from "../../evidence/schemas.ts";
import { runOuter } from "../outer.ts";
import type { OuterProcessRunner } from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  OUTER_DIR,
  REPO_ROOT,
  RUN_ID,
  sendControl,
  writeHarborTrialOutputs,
} from "./outerTestHelpers.ts";

describe("outer timeout handling and dispatch guards", () => {
  it("keeps reward after agent timeout diagnostic only", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    try {
      const jobsDir = join(tempRoot, "jobs-timeout");
      await mkdir(jobsDir, { mode: 0o700 });
      const row = await runOuter({
        slot,
        taskDir,
        jobs: jobsDir,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeOuterSlotResult({
            exitCode: null,
            supervisorTimeout: true,
          });
        },
        runProcess: async (invocation) => {
          expect(invocation.command).toBe("uvx");
          expect(invocation.argv).toContain("--no-force-build");
          expect(invocation.argv).toContain("magpie_harbor:MagpieAgent");
          expect(invocation.env.PYTHONPATH).toBe(OUTER_DIR);
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const setupReply = await sendControl(socketPath, {
            op: "setup",
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-outer-1",
          });
          expect(setupReply.accepted).toBe(true);
          const runReply = await sendControl(socketPath, {
            op: "run",
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-outer-1",
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          expect(runReply.accepted).toBe(true);
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir,
            jobName,
            taskName: slot.task,
            reward: "1",
            exceptionType: "AgentTimeoutError",
            pytestSummary: "=== 4 passed in 0.85s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(ATTEMPT_SCHEMA.safeParse(row).success).toBe(true);
      expect([row.grade.timedPass, row.grade.successAfterTimeout]).toEqual([
        false,
        true,
      ]);
      expect(row.grade.complete).toBe(true);
      expect(row.grade.reward).toBe(1);
      expect(row.execution.nativeTimeout).toBe(true);
      expect(row.execution.supervisorTimeout).toBe(true);
      expect(row.valid).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("marks missing reward and zero collected tests as incomplete", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runCase = async (options: {
      name: string;
      reward: string | null;
      pytestSummary: string;
    }) => {
      const jobsDir = join(tempRoot, options.name);
      await mkdir(jobsDir, { mode: 0o700 });
      return runOuter({
        slot,
        taskDir,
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
            arm: slot.arm,
            model: slot.model,
            containerId: `ctr-${options.name}`,
          };
          await sendControl(socketPath, { op: "setup", ...base });
          await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir,
            jobName,
            taskName: slot.task,
            reward: options.reward,
            pytestSummary: options.pytestSummary,
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
    };
    try {
      const missingRow = await runCase({
        name: "jobs-missing-reward",
        reward: null,
        pytestSummary: "=== 4 passed in 0.50s ===\n",
      });
      expect(missingRow.grade.complete).toBe(false);
      expect(missingRow.grade.reasonCodes).toContain("missing_reward");
      expect(missingRow.valid).toBe(false);

      const zeroRow = await runCase({
        name: "jobs-zero-collect",
        reward: "0",
        pytestSummary: "no tests ran in 0.01s\n",
      });
      expect(zeroRow.grade.complete).toBe(false);
      expect(zeroRow.grade.reasonCodes).toContain("no_tests_collected");
      expect(zeroRow.valid).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects duplicate dispatch, model mismatch, and altered instruction hash", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    try {
      const guardJobs = join(tempRoot, "jobs-guards");
      await mkdir(guardJobs, { mode: 0o700 });
      let dispatchCount = 0;
      const runWithGuards: OuterProcessRunner = async (invocation) => {
        const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
        const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
        const base = {
          token,
          arm: slot.arm,
          model: slot.model,
          containerId: "ctr-outer-4",
        };
        const badModel = await sendControl(socketPath, {
          op: "setup",
          ...base,
          model: "openai/gpt-5",
        });
        expect(badModel.accepted).toBe(false);
        const goodSetup = await sendControl(socketPath, {
          op: "setup",
          ...base,
        });
        expect(goodSetup.accepted).toBe(true);
        const badInstr = await sendControl(socketPath, {
          op: "run",
          ...base,
          instructionSha256: "f".repeat(64),
          startNs: String(process.hrtime.bigint()),
        });
        expect(badInstr.accepted).toBe(false);
        const goodRun = await sendControl(socketPath, {
          op: "run",
          ...base,
          instructionSha256,
          startNs: String(process.hrtime.bigint()),
        });
        expect(goodRun.accepted).toBe(true);
        const dupRun = await sendControl(socketPath, {
          op: "run",
          ...base,
          instructionSha256,
          startNs: String(process.hrtime.bigint()),
        });
        expect(dupRun.accepted).toBe(false);
        const jobName =
          invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
        await writeHarborTrialOutputs({
          jobsDir: guardJobs,
          jobName,
          taskName: slot.task,
          reward: "1",
          pytestSummary: "=== 3 passed in 0.20s ===\n",
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const passRow = await runOuter({
        slot,
        taskDir,
        jobs: guardJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        dockerHost: "unix:///tmp/colima-outer.sock",
        toolPath: "/custom/bin:/usr/bin",
        executeSlot: async () => {
          dispatchCount += 1;
          return makeFakeOuterSlotResult();
        },
        runProcess: async (invocation) => {
          expect(invocation.env.DOCKER_HOST).toBe(
            "unix:///tmp/colima-outer.sock",
          );
          expect(invocation.env.PATH).toBe("/custom/bin:/usr/bin");
          return runWithGuards(invocation);
        },
      });
      expect(dispatchCount).toBe(1);
      expect(passRow.grade.timedPass).toBe(true);
      expect(passRow.grade.successAfterTimeout).toBe(false);
      expect(passRow.grade.complete).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
