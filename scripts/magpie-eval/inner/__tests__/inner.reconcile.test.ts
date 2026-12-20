import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTEMPT_SCHEMA } from "../../evidence/schemas.ts";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { buildSmevalsRunArgv, runInner, runInnerRunner } from "../inner.ts";
import {
  CONFIG_ID,
  createSmevalsRunDir,
  firstInnerSlot,
  makeFakeSlotResult,
  REPO_ROOT,
  RUN_ID,
  writeNativeRecords,
} from "./testHelpers.ts";

type MutatedEnvCase =
  | "SMEVALS_MODEL"
  | "SMEVALS_TASK"
  | "SMEVALS_PROMPT"
  | "SMEVALS_TASK_FIXTURE"
  | "SMEVALS_RUN_DIR"
  | "EXTRA_ARG";

function _buildMutatedOverrides(
  mutated: MutatedEnvCase,
  fixturePrompt: string,
  outsideDir: string,
): Record<string, string> {
  if (mutated === "SMEVALS_MODEL") {
    return { SMEVALS_MODEL: "openai/gpt-5" };
  }
  if (mutated === "SMEVALS_TASK") {
    return { SMEVALS_TASK: "stable-dedupe" };
  }
  if (mutated === "SMEVALS_PROMPT") {
    return { SMEVALS_PROMPT: `${fixturePrompt}\nExtra hidden line.` };
  }
  if (mutated === "SMEVALS_TASK_FIXTURE") {
    return { SMEVALS_TASK_FIXTURE: "stable-dedupe" };
  }
  if (mutated === "SMEVALS_RUN_DIR") {
    return { SMEVALS_RUN_DIR: outsideDir };
  }
  return {};
}

describe("inner smevals driver reconciliation", () => {
  it("classifies a failed grade and a missing grade from immutable records", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-reconcile-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      const failRuns = join(tempRoot, "runs-fail");
      await mkdir(failRuns, { mode: 0o700 });
      let runnerStdout = "";
      const row = await runInner({
        slot,
        runs: failRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeSlotResult({ exitCode: 0 });
        },
        runProcess: async (invocation) => {
          expect(invocation.command).toBe("uvx");
          expect(invocation.argv).toEqual(
            buildSmevalsRunArgv({
              evalDir: join(REPO_ROOT, "evals", "magpie", "inner"),
              arm: slot.arm,
              task: slot.task as "inclusive-date-filter",
              runsDir: failRuns,
            }),
          );
          const runDir = await createSmevalsRunDir(failRuns, slot);
          const runnerExit = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...invocation.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              runnerStdout += chunk;
            },
          });
          expect(runnerExit).toBe(0);
          await writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: runnerExit,
            outputText: runnerStdout,
            gradeRecord: {
              outcome: "fail",
              score: 0.0,
              tags: ["task_failed"],
              checks: [
                {
                  checker: "./check.mjs",
                  ok: false,
                  score: 0.0,
                  metrics: {
                    complete: true,
                    scope_valid: true,
                    tests_collected: 5,
                    tests_passed: 2,
                    tests_failed: 3,
                    timed_out: false,
                  },
                  tags: ["task_failed"],
                },
              ],
            },
          });
          return { exitCode: 1, stdout: "", stderr: "1 run(s) graded as fail" };
        },
      });
      expect(runnerStdout).toBe("completed\n");
      expect(ATTEMPT_SCHEMA.safeParse(row).success).toBe(true);
      expect(row.grade.timedPass).toBe(false);
      expect(row.grade.complete).toBe(true);
      expect(row.grade.outcome).toBe("fail");
      expect(row.grade.collected).toEqual({ status: "observed", value: 5 });
      expect(row.grade.passed).toEqual({ status: "observed", value: 2 });
      expect(row.grade.failed).toEqual({ status: "observed", value: 3 });
      expect(row.valid).toBe(true);

      const missingRuns = join(tempRoot, "runs-missing");
      await mkdir(missingRuns, { mode: 0o700 });
      const missingRow = await runInner({
        slot,
        runs: missingRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          return makeFakeSlotResult({ exitCode: 0 });
        },
        runProcess: async (invocation) => {
          const runDir = await createSmevalsRunDir(missingRuns, slot);
          let output = "";
          const exitCode = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...invocation.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              output += chunk;
            },
          });
          await writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: exitCode,
            outputText: output,
          });
          return { exitCode: 1, stdout: "", stderr: "checker crashed" };
        },
      });
      expect(ATTEMPT_SCHEMA.safeParse(missingRow).success).toBe(true);
      expect(missingRow.grade.complete).toBe(false);
      expect(missingRow.grade.timedPass).toBe(false);
      expect(missingRow.grade.reasonCodes).toContain("missing_grade");
      expect(missingRow.valid).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects mutated SMEVALS_* env vars and extra argv without launching", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-mut-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    const envCases: readonly MutatedEnvCase[] = [
      "SMEVALS_MODEL",
      "SMEVALS_TASK",
      "SMEVALS_PROMPT",
      "SMEVALS_TASK_FIXTURE",
      "SMEVALS_RUN_DIR",
      "EXTRA_ARG",
    ];
    try {
      for (const mutated of envCases) {
        const mutRuns = join(tempRoot, `runs-mut-${mutated}`);
        await mkdir(mutRuns, { mode: 0o700 });
        const outsideDir = join(tempRoot, `outside-${mutated}`);
        await mkdir(outsideDir, { mode: 0o700 });
        let launches = 0;
        await expect(
          runInner({
            slot,
            runs: mutRuns,
            campaignId: RUN_ID,
            configId: CONFIG_ID,
            repoRoot: REPO_ROOT,
            executeSlot: async () => {
              launches += 1;
              return makeFakeSlotResult();
            },
            runProcess: async (invocation) => {
              const runDir = await createSmevalsRunDir(mutRuns, slot);
              const env: Record<string, string | undefined> = {
                ...invocation.env,
                SMEVALS_MODEL: slot.model,
                SMEVALS_TASK: slot.task,
                SMEVALS_TASK_FIXTURE: slot.task,
                SMEVALS_PROMPT: fixture.prompt,
                SMEVALS_RUN_DIR: runDir,
                ..._buildMutatedOverrides(mutated, fixture.prompt, outsideDir),
              };
              const exitCode = await runInnerRunner(slot.arm, {
                argv: mutated === "EXTRA_ARG" ? ["--unexpected"] : [],
                env,
                repoRoot: REPO_ROOT,
                writeStdout: () => {},
              });
              expect(exitCode).not.toBe(0);
              return { exitCode, stdout: "", stderr: "rejected" };
            },
          }),
        ).rejects.toThrow();
        expect(launches).toBe(0);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
