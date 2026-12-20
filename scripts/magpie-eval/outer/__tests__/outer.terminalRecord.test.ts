import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Attempt } from "../../evidence/schemas.ts";
import type { Slot } from "../../schedule/schedule.ts";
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

async function runArtifactCase(options: {
  tempRoot: string;
  slot: Readonly<Slot>;
  taskDir: string;
  instructionSha256: string;
  name: string;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  writeArtifacts: (trialDir: string) => Promise<void>;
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
        containerId: `ctr-${options.name}`,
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
      await options.writeArtifacts(trialDir);
      return {
        exitCode: options.exitCode,
        signal: options.signal ?? null,
        stdout: "",
        stderr: "",
      };
    },
  });
}

async function writeVerifierPassFiles(
  trialDir: string,
  rewardText: string,
): Promise<void> {
  await writeFile(join(trialDir, "verifier", "reward.txt"), `${rewardText}\n`, {
    mode: 0o600,
  });
  await writeFile(
    join(trialDir, "verifier", "test-stdout.txt"),
    "=== 3 passed in 0.20s ===\n",
    { mode: 0o600 },
  );
}

describe("outer terminal trial record validation and process exit status", () => {
  it("faults on missing, non-terminal, wrong-arm, crash-exit, exception, or mismatched rewards", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const baseResult = {
      id: "trial-0001",
      task_name: slot.task,
      trial_name: `${slot.task}__trial01`,
      finished_at: "2026-12-19T00:05:00.000Z",
      agent_info: { name: "magpie-harbor", version: "0.1.0" },
      config: {
        agent: { model_name: slot.model, kwargs: { arm: slot.arm } },
      },
      verifier_result: { rewards: { reward: 1 } },
      exception_info: null,
    };
    const common = { tempRoot, slot, taskDir, instructionSha256 };

    try {
      const missingResultRow = await runArtifactCase({
        ...common,
        name: "missing-result",
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
        },
      });
      expect(missingResultRow.grade.complete).toBe(false);
      expect(missingResultRow.grade.outcome).toBe("fault");
      expect(missingResultRow.grade.reward).toBeNull();
      expect(missingResultRow.valid).toBe(false);

      const nonTerminalRow = await runArtifactCase({
        ...common,
        name: "non-terminal",
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify({ ...baseResult, finished_at: null }),
            { mode: 0o600 },
          );
        },
      });
      expect(nonTerminalRow.grade.complete).toBe(false);
      expect(nonTerminalRow.grade.outcome).toBe("fault");
      expect(nonTerminalRow.grade.reward).toBeNull();
      expect(nonTerminalRow.valid).toBe(false);

      const wrongArmRow = await runArtifactCase({
        ...common,
        name: "wrong-arm",
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify({
              ...baseResult,
              config: {
                agent: {
                  model_name: slot.model,
                  kwargs: { arm: "magpie-legacy" },
                },
              },
            }),
            { mode: 0o600 },
          );
        },
      });
      expect(wrongArmRow.grade.complete).toBe(false);
      expect(wrongArmRow.grade.outcome).toBe("fault");
      expect(wrongArmRow.grade.reasonCodes).toContain("pin_mismatch");
      expect(wrongArmRow.valid).toBe(false);

      const crashExitRow = await runArtifactCase({
        ...common,
        name: "crash-exit",
        exitCode: 1,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify(baseResult),
            { mode: 0o600 },
          );
        },
      });
      expect(crashExitRow.grade.complete).toBe(false);
      expect(crashExitRow.grade.outcome).toBe("fault");
      expect(crashExitRow.grade.reward).toBeNull();
      expect(crashExitRow.grade.reasonCodes).toContain("process_error");
      expect(crashExitRow.valid).toBe(false);

      const exceptionRow = await runArtifactCase({
        ...common,
        name: "unexpected-exc",
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify({
              ...baseResult,
              exception_info: { exception_type: "DockerComposeError" },
            }),
            { mode: 0o600 },
          );
        },
      });
      expect(exceptionRow.grade.complete).toBe(false);
      expect(exceptionRow.grade.outcome).toBe("fault");
      expect(exceptionRow.grade.reward).toBeNull();
      expect(exceptionRow.valid).toBe(false);

      const mismatchRewardRow = await runArtifactCase({
        ...common,
        name: "reward-mismatch",
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "0");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify(baseResult),
            { mode: 0o600 },
          );
        },
      });
      expect(mismatchRewardRow.grade.complete).toBe(false);
      expect(mismatchRewardRow.grade.outcome).toBe("fault");
      expect(mismatchRewardRow.grade.reward).toBeNull();
      expect(mismatchRewardRow.valid).toBe(false);

      // spawnHarborProcess drains large noisy stdout/stderr without buffering.
      const noisyResult = await spawnHarborProcess({
        command: process.execPath,
        argv: [
          "-e",
          'const chunk = "X".repeat(65536); for (let i = 0; i < 32; i++) { process.stdout.write(chunk); process.stderr.write(chunk); } process.exitCode = 7;',
        ],
        cwd: tempRoot,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      });
      expect(noisyResult.exitCode).toBe(7);
      expect(noisyResult.stdout).toBe("");
      expect(noisyResult.stderr).toBe("");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("accepts Harbor 0.30.0 qualified harborRef task_name and rejects mismatched task_name", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runTaskNameCase = (name: string, taskName: string) => {
      return runArtifactCase({
        tempRoot,
        slot,
        taskDir,
        instructionSha256,
        name,
        exitCode: 0,
        writeArtifacts: async (trialDir) => {
          await writeVerifierPassFiles(trialDir, "1");
          await writeFile(
            join(trialDir, "result.json"),
            JSON.stringify({
              id: "trial-0001",
              task_name: taskName,
              trial_name: `${slot.task}__trial01`,
              finished_at: "2026-12-19T00:05:00.000Z",
              agent_info: { name: "magpie-harbor", version: "0.1.0" },
              config: {
                agent: { model_name: slot.model, kwargs: { arm: slot.arm } },
              },
              agent_result: { metadata: { arm: slot.arm } },
              verifier_result: { rewards: { reward: 1 } },
              exception_info: null,
            }),
            { mode: 0o600 },
          );
        },
      });
    };

    try {
      const harborRefRow = await runTaskNameCase(
        "harbor-ref",
        `terminal-bench/${slot.task}`,
      );
      expect(harborRefRow.valid).toBe(true);
      expect(harborRefRow.grade.complete).toBe(true);
      expect(harborRefRow.grade.outcome).toBe("pass");
      expect(harborRefRow.grade.reward).toBe(1);

      const wrongTaskRow = await runTaskNameCase(
        "wrong-task",
        "terminal-bench/log-summary-date-ranges",
      );
      expect(wrongTaskRow.valid).toBe(false);
      expect(wrongTaskRow.grade.complete).toBe(false);
      expect(wrongTaskRow.grade.outcome).toBe("fault");
      expect(wrongTaskRow.grade.reasonCodes).toContain("pin_mismatch");

      const wrongOrgRow = await runTaskNameCase(
        "wrong-org",
        `other-org/${slot.task}`,
      );
      expect(wrongOrgRow.valid).toBe(false);
      expect(wrongOrgRow.grade.complete).toBe(false);
      expect(wrongOrgRow.grade.outcome).toBe("fault");
      expect(wrongOrgRow.grade.reasonCodes).toContain("pin_mismatch");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
