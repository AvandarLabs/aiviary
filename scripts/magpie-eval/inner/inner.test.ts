import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ATTEMPT_SCHEMA } from "../evidence/schemas.ts";
import { loadFixture } from "../fixtures/fixtures.ts";
import {
  buildSchedule,
  INNER_VERIFIER_SECONDS,
  SCHEDULE_MODEL,
} from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import {
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  buildSmevalsRunArgv,
  buildSmevalsToolEnv,
  extractSmevalsReportCounts,
  recoverMissingInnerGrade,
  runInner,
  runInnerRunner,
  runNativeSmevalsReport,
} from "./inner.ts";
import type { NativeProcessInvocation, NativeProcessResult } from "./inner.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const COMMON_ID = "a".repeat(64);
const CONFIG_ID = "b".repeat(64);
const RUN_ID = "run-inner01";

/** Returns the first scheduled inner slot (`inclusive-date-filter`, bare-pi). */
function _firstInnerSlot(): Slot {
  const slot = buildSchedule(COMMON_ID, { root: REPO_ROOT }).find((item) => {
    return item.tier === "inner";
  });
  if (slot === undefined) {
    throw new Error("Expected at least one inner slot.");
  }
  return slot;
}

/** Builds a deterministic complete `RunSlotResult` for fake supervisor runs. */
function _makeFakeSlotResult(options?: {
  exitCode?: number | null;
  supervisorTimeout?: boolean;
  terminalReason?: RunSlotResult["execution"]["terminalReason"];
  coverage?: RunSlotResult["execution"]["coverage"];
  stopConfirmed?: boolean;
}): RunSlotResult {
  const exitCode = options?.exitCode ?? 0;
  const supervisorTimeout = options?.supervisorTimeout ?? false;
  const terminalReason =
    options?.terminalReason ??
    (supervisorTimeout
      ? "supervisor_timeout"
      : exitCode === 0
        ? "normal_stop"
        : "nonzero_exit");
  return {
    execution: {
      exitCode,
      signal: null,
      supervisorTimeout,
      nativeTimeout: false,
      terminalReason,
      turns: { status: "observed", value: 1 },
      requestedCalls: { status: "observed", value: 1 },
      callStarts: { status: "observed", value: 1 },
      callFailures: { status: "observed", value: 0 },
      errors: { status: "observed", value: 0 },
      guardEvents: { status: "observed", value: 0 },
      editEvents: { status: "observed", value: 1 },
      compactionEvents: { status: "observed", value: 0 },
      requests: { status: "observed", value: 1 },
      firstPromptTokens: { status: "observed", value: 120 },
      inputTokens: { status: "observed", value: 120 },
      cacheReadTokens: { status: "observed", value: 0 },
      cacheWriteTokens: { status: "observed", value: 0 },
      outputTokens: { status: "observed", value: 30 },
      interruptedRequests: { status: "observed", value: 0 },
      drainedRequests: { status: "observed", value: 0 },
      deliveredBytes: { status: "observed", value: 512 },
      counterSource: "relay_and_pi",
      coverage: options?.coverage ?? "complete",
    },
    initial: undefined,
    elapsedMs: supervisorTimeout ? 300_000 : 1_250,
    terminationLatencyMs: 12,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T00:00:00.000Z",
    stopConfirmed: options?.stopConfirmed ?? true,
    failureReasons: [],
  };
}

/** Creates a fake smevals run directory matching smevals namespace layout. */
async function _createSmevalsRunDir(
  runsDir: string,
  slot: Readonly<Slot>,
  stamp = "2026-12-19T00-00-00Z",
): Promise<string> {
  const dir = join(
    runsDir,
    "magpie-m2-inner",
    slot.task,
    slot.arm,
    "ollama-inkling-2-mini-128k",
    stamp,
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Writes a realistic `run.yaml` and optional `grades/default/grade.yaml`. */
async function _writeNativeRecords(options: {
  runDir: string;
  slot: Readonly<Slot>;
  prompt: string;
  runnerExitCode: number;
  outputText: string;
  gradeRecord?: Record<string, unknown>;
}): Promise<void> {
  await writeFile(join(options.runDir, "output.txt"), options.outputText, {
    mode: 0o600,
  });
  await writeFile(
    join(options.runDir, "run.yaml"),
    stringifyYaml({
      task: {
        name: options.slot.task,
        fixture: options.slot.task,
        prompt: options.prompt,
      },
      config: {
        name: options.slot.arm,
        runner: `../runners/${options.slot.arm}.mjs`,
        model: options.slot.model,
      },
      started: "2026-12-19T00:00:00+00:00",
      duration_seconds: 1.25,
      exit_code: options.runnerExitCode,
    }),
    { mode: 0o600 },
  );
  if (options.gradeRecord !== undefined) {
    const gradeDir = join(options.runDir, "grades", "default");
    await mkdir(gradeDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(gradeDir, "grade.yaml"),
      stringifyYaml(options.gradeRecord),
      { mode: 0o600 },
    );
  }
}

describe("inner smevals driver and runner reconciliation", () => {
  it("classifies a failed grade from both immutable records", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-test-")),
    );
    const slot = _firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      // 1. Nonzero CLI exit + completed failing grade -> timedPass false, complete true.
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
          return _makeFakeSlotResult({ exitCode: 0 });
        },
        runProcess: async (inv) => {
          expect(inv.command).toBe("uvx");
          expect(inv.argv).toEqual(
            buildSmevalsRunArgv({
              evalDir: join(REPO_ROOT, "evals", "magpie", "inner"),
              arm: slot.arm,
              task: slot.task as "inclusive-date-filter",
              runsDir: failRuns,
            }),
          );
          const runDir = await _createSmevalsRunDir(failRuns, slot);
          const runnerExit = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...inv.env,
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
          await _writeNativeRecords({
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

      // 2. Missing grade must yield grade.complete === false (incomplete, not a loss).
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
          return _makeFakeSlotResult({ exitCode: 0 });
        },
        runProcess: async (inv) => {
          const runDir = await _createSmevalsRunDir(missingRuns, slot);
          let out = "";
          const exitCode = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...inv.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              out += chunk;
            },
          });
          await _writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: exitCode,
            outputText: out,
          });
          return { exitCode: 1, stdout: "", stderr: "checker crashed" };
        },
      });
      expect(ATTEMPT_SCHEMA.safeParse(missingRow).success).toBe(true);
      expect(missingRow.grade.complete).toBe(false);
      expect(missingRow.grade.timedPass).toBe(false);
      expect(missingRow.grade.reasonCodes).toContain("missing_grade");
      expect(missingRow.valid).toBe(false);

      // 3. Mutate each SMEVALS_* variable independently and extra argv -> assert NO launch.
      const envCases = [
        "SMEVALS_MODEL",
        "SMEVALS_TASK",
        "SMEVALS_PROMPT",
        "SMEVALS_TASK_FIXTURE",
        "SMEVALS_RUN_DIR",
        "EXTRA_ARG",
      ] as const;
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
              return _makeFakeSlotResult();
            },
            runProcess: async (inv) => {
              const runDir = await _createSmevalsRunDir(mutRuns, slot);
              const env: Record<string, string | undefined> = {
                ...inv.env,
                SMEVALS_MODEL: slot.model,
                SMEVALS_TASK: slot.task,
                SMEVALS_TASK_FIXTURE: slot.task,
                SMEVALS_PROMPT: fixture.prompt,
                SMEVALS_RUN_DIR: runDir,
              };
              if (mutated === "SMEVALS_MODEL") {
                env.SMEVALS_MODEL = "openai/gpt-5";
              } else if (mutated === "SMEVALS_TASK") {
                env.SMEVALS_TASK = "stable-dedupe";
              } else if (mutated === "SMEVALS_PROMPT") {
                env.SMEVALS_PROMPT = `${fixture.prompt}\nExtra hidden line.`;
              } else if (mutated === "SMEVALS_TASK_FIXTURE") {
                env.SMEVALS_TASK_FIXTURE = "stable-dedupe";
              } else if (mutated === "SMEVALS_RUN_DIR") {
                env.SMEVALS_RUN_DIR = outsideDir;
              }
              const exit = await runInnerRunner(slot.arm, {
                argv: mutated === "EXTRA_ARG" ? ["--unexpected"] : [],
                env,
                repoRoot: REPO_ROOT,
                writeStdout: () => {},
              });
              expect(exit).not.toBe(0);
              return { exitCode: exit, stdout: "", stderr: "rejected" };
            },
          }),
        ).rejects.toThrow();
        expect(launches).toBe(0);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("recovers missing grades without regrade, never overwrites grades, and extracts report counts", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-recover-")),
    );
    const slot = _firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    const evalDir = join(REPO_ROOT, "evals", "magpie", "inner");
    try {
      const runsDir = join(tempRoot, "runs");
      const runDir = await _createSmevalsRunDir(runsDir, slot);
      await _writeNativeRecords({
        runDir,
        slot,
        prompt: fixture.prompt,
        runnerExitCode: 0,
        outputText: "completed\n",
      });
      await mkdir(join(runDir, ".magpie-snapshot"), { mode: 0o700 });
      await writeFile(
        join(runDir, ".magpie-snapshot", "snapshot.json"),
        JSON.stringify({ schemaVersion: 1 }),
        { mode: 0o600 },
      );

      // 1. Missing grade + intact private inputs -> invokes `smevals grade` WITHOUT --regrade.
      const seenInvocations: NativeProcessInvocation[] = [];
      const recovered = await recoverMissingInnerGrade({
        evalDir,
        runsDir,
        runDir,
        dockerHost: "unix:///tmp/colima-recover.sock",
        toolPath: "/custom/recover:/usr/bin",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        runProcess: async (inv): Promise<NativeProcessResult> => {
          seenInvocations.push(inv);
          expect(inv.argv).toEqual(buildSmevalsGradeArgv({ evalDir, runsDir }));
          expect(inv.argv).not.toContain("--regrade");
          expect(inv.env.DOCKER_HOST).toBe("unix:///tmp/colima-recover.sock");
          expect(inv.env.PATH).toBe("/custom/recover:/usr/bin");
          expect(inv.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          const gradeDir = join(runDir, "grades", "default");
          await mkdir(gradeDir, { recursive: true, mode: 0o700 });
          await writeFile(
            join(gradeDir, "grade.yaml"),
            stringifyYaml({ outcome: "pass", score: 1.0, checks: [] }),
            { mode: 0o600 },
          );
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });
      expect(recovered).toBe(true);
      expect(seenInvocations).toHaveLength(1);

      // 2. Existing grade must NEVER be overwritten or re-graded.
      const secondTry = await recoverMissingInnerGrade({
        evalDir,
        runsDir,
        runDir,
        runProcess: async () => {
          throw new Error("must not regrade existing grade");
        },
      });
      expect(secondTry).toBe(false);

      // 3. Native report extracts only allowlisted numeric counts.
      const sampleReport = [
        "# magpie-m2-inner",
        "",
        "- Grader: default (version abc1234)",
        "- Graded: 16 runs (7 failed, 0 ungraded)",
        "- Generated: 2026-12-19T00:00:00Z",
        "- ⚠ 1 of 16 grades came from an older version of grader 'default'",
      ].join("\n");
      expect(extractSmevalsReportCounts(sampleReport)).toEqual({
        graded: 16,
        failed: 7,
        ungraded: 0,
        stale: 1,
      });
      const counts = await runNativeSmevalsReport({
        evalDir,
        runsDir,
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        runProcess: async (inv) => {
          expect(inv.argv).toEqual(
            buildSmevalsReportArgv({ evalDir, runsDir }),
          );
          expect(inv.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          return { exitCode: 0, stdout: sampleReport, stderr: "" };
        },
      });
      await expect(
        runNativeSmevalsReport({
          evalDir,
          runsDir,
          uvPythonInstallDir: "relative/uv/python",
          runProcess: async () => {
            throw new Error("must not run report with invalid uv python dir");
          },
        }),
      ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
      expect(counts).toEqual({
        graded: 16,
        failed: 7,
        ungraded: 0,
        stale: 1,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates configs, executable runners, sterile tool env, timeout-with-pass, and symlink rejection", async () => {
    // 1. Validate configs/{bare-pi,magpie-legacy}.yaml and executable runners/*.mjs.
    for (const arm of ["bare-pi", "magpie-legacy"] as const) {
      const cfgPath = join(
        REPO_ROOT,
        "evals",
        "magpie",
        "inner",
        "configs",
        `${arm}.yaml`,
      );
      const runnerPath = join(
        REPO_ROOT,
        "evals",
        "magpie",
        "inner",
        "runners",
        `${arm}.mjs`,
      );
      const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(cfg).toEqual({
        name: arm,
        model: SCHEDULE_MODEL,
        runner: `../runners/${arm}.mjs`,
      });
      const runnerStat = await lstat(runnerPath);
      expect(runnerStat.isFile()).toBe(true);
      expect((runnerStat.mode & 0o111) !== 0).toBe(true);
    }

    // 2. Validate sterile tooling env excludes credentials, pins UV_OFFLINE=1,
    // uses controlled host PATH by default, forwards optional DOCKER_HOST with
    // isolated HOME, and forwards MAGPIE_STAGED_NODE when configured.
    const defaultToolEnv = buildSmevalsToolEnv({
      emptyHome: "/tmp/empty-home",
      uvCacheDir: "/tmp/uv-cache",
    });
    expect(defaultToolEnv.HOME).toBe("/tmp/empty-home");
    expect(defaultToolEnv.DOCKER_HOST).toBeUndefined();
    expect(defaultToolEnv.DOCKER_CONFIG).toBeUndefined();
    const defaultPathDirs = (defaultToolEnv.PATH ?? "").split(":");
    expect(defaultPathDirs).toContain(dirname(process.execPath));
    expect(defaultPathDirs).toContain("/opt/homebrew/bin");
    expect(defaultPathDirs).not.toContain("/opt/m2/bin");

    const toolEnv = buildSmevalsToolEnv({
      emptyHome: "/tmp/empty-home",
      uvCacheDir: "/tmp/uv-cache",
      uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      path: "/opt/m2/bin:/usr/bin:/bin",
      stagedNode: "/tmp/inputs/runtime/bin",
      dockerHost: "unix:///Users/example/.colima/default/docker.sock",
    });
    expect(toolEnv.UV_OFFLINE).toBe("1");
    expect(toolEnv.HOME).toBe("/tmp/empty-home");
    expect(toolEnv.UV_CACHE_DIR).toBe("/tmp/uv-cache");
    expect(toolEnv.UV_PYTHON_INSTALL_DIR).toBe(
      "/Users/example/.local/share/uv/python",
    );
    expect(toolEnv.MAGPIE_STAGED_NODE).toBe("/tmp/inputs/runtime/bin");
    expect(toolEnv.DOCKER_HOST).toBe(
      "unix:///Users/example/.colima/default/docker.sock",
    );
    expect(toolEnv.DOCKER_CONFIG).toBeUndefined();
    expect(toolEnv.OPENAI_API_KEY).toBeUndefined();
    expect(toolEnv.ANTHROPIC_API_KEY).toBeUndefined();

    // 3. Timed-out agent with passing grade yields timedPass=false, successAfterTimeout=true.
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-timeout-")),
    );
    const slot = _firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      const runsDir = join(tempRoot, "runs");
      await mkdir(runsDir, { mode: 0o700 });
      const timedRow = await runInner({
        slot,
        runs: runsDir,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return _makeFakeSlotResult({
            exitCode: null,
            supervisorTimeout: true,
          });
        },
        runProcess: async (inv) => {
          const runDir = await _createSmevalsRunDir(runsDir, slot);
          let out = "";
          const exitCode = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...inv.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              out += chunk;
            },
          });
          expect(out).toBe("timed_out\n");
          expect(exitCode).toBe(124);
          await _writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: exitCode,
            outputText: out,
            gradeRecord: {
              outcome: "pass",
              score: 1.0,
              tags: ["ok"],
              checks: [
                {
                  checker: "./check.mjs",
                  ok: true,
                  score: 1.0,
                  metrics: {
                    complete: true,
                    scope_valid: true,
                    tests_collected: 5,
                    tests_passed: 5,
                    tests_failed: 0,
                    timed_out: false,
                  },
                  tags: ["ok"],
                },
              ],
            },
          });
          return { exitCode: 1, stdout: "", stderr: "1 run(s) failed" };
        },
      });
      expect(timedRow.grade.complete).toBe(true);
      expect(timedRow.grade.timedPass).toBe(false);
      expect(timedRow.grade.successAfterTimeout).toBe(true);
      expect(timedRow.grade.reward).toBe(1);
      expect(timedRow.slot.verifierSeconds).toBe(INNER_VERIFIER_SECONDS);

      // 4. Reject symlinked runs directory before dispatch.
      const linkedRuns = join(tempRoot, "linked-runs");
      await symlink(runsDir, linkedRuns);
      await expect(
        runInner({
          slot,
          runs: linkedRuns,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow();

      // 5. Never return exitCode 0 when stopConfirmed is false or coverage is partial;
      // retain telemetry in an invalid Attempt instead of discarding it.
      const unconfirmedRuns = join(tempRoot, "runs-unconfirmed");
      await mkdir(unconfirmedRuns, { mode: 0o700 });
      let unconfirmedExit = 0;
      let unconfirmedOut = "";
      const unconfirmedRow = await runInner({
        slot,
        runs: unconfirmedRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          return _makeFakeSlotResult({
            exitCode: 0,
            stopConfirmed: false,
            coverage: "partial",
          });
        },
        runProcess: async (inv) => {
          const runDir = await _createSmevalsRunDir(unconfirmedRuns, slot);
          unconfirmedExit = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...inv.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              unconfirmedOut += chunk;
            },
          });
          await _writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: unconfirmedExit,
            outputText: unconfirmedOut,
          });
          return { exitCode: 1, stdout: "", stderr: "unconfirmed stop" };
        },
      });
      expect(unconfirmedOut).toBe("failed\n");
      expect(unconfirmedExit).toBe(1);
      expect(unconfirmedRow.valid).toBe(false);
      expect(unconfirmedRow.invalidationReasons).toContain("stop_unconfirmed");
      expect(unconfirmedRow.invalidationReasons).toContain(
        "accounting_incomplete",
      );
      expect(unconfirmedRow.execution.firstPromptTokens).toEqual({
        status: "observed",
        value: 120,
      });

      // 8. Corrupt/truncated run.yaml and grade.yaml after crash record incomplete grade
      // without throwing or discarding parent execution telemetry.
      const corruptRuns = join(tempRoot, "runs-corrupt-yaml");
      await mkdir(corruptRuns, { mode: 0o700 });
      const corruptRow = await runInner({
        slot,
        runs: corruptRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          return _makeFakeSlotResult({ stopConfirmed: true });
        },
        runProcess: async (inv) => {
          const runDir = await _createSmevalsRunDir(corruptRuns, slot);
          const runnerExit = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...inv.env,
              SMEVALS_RUN_DIR: runDir,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_MODEL: slot.model,
              SMEVALS_PROMPT: fixture.prompt,
            },
            repoRoot: REPO_ROOT,
            writeStdout: () => {},
          });
          expect(runnerExit).toBe(0);
          await mkdir(join(runDir, "grades", "default"), {
            recursive: true,
            mode: 0o700,
          });
          await writeFile(join(runDir, "run.yaml"), "id: [unterminated\n", {
            mode: 0o600,
          });
          await writeFile(
            join(runDir, "grades", "default", "grade.yaml"),
            "results: [corrupt: yaml:\n",
            { mode: 0o600 },
          );
          return { exitCode: 1, stdout: "", stderr: "crash" };
        },
      });
      expect(corruptRow.valid).toBe(false);
      expect(corruptRow.grade.complete).toBe(false);
      expect(corruptRow.grade.reasonCodes).toContain("missing_grade");
      expect(corruptRow.execution.firstPromptTokens).toEqual({
        status: "observed",
        value: 120,
      });

      // 9. Concurrent control connections dispatch executeSlot strictly once and forward dockerHost/toolPath.
      const raceRuns = join(tempRoot, "runs-race");
      await mkdir(raceRuns, { mode: 0o700 });
      let raceDispatches = 0;
      await runInner({
        slot,
        runs: raceRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        dockerHost: "unix:///tmp/colima-inner.sock",
        toolPath: "/custom/inner:/usr/bin",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          raceDispatches += 1;
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, 20);
          });
          return _makeFakeSlotResult({ stopConfirmed: true });
        },
        runProcess: async (inv) => {
          expect(inv.env.DOCKER_HOST).toBe("unix:///tmp/colima-inner.sock");
          expect(inv.env.PATH).toBe("/custom/inner:/usr/bin");
          expect(inv.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          const runDir = await _createSmevalsRunDir(raceRuns, slot);
          const runnerEnv = {
            ...inv.env,
            SMEVALS_RUN_DIR: runDir,
            SMEVALS_TASK: slot.task,
            SMEVALS_TASK_FIXTURE: slot.task,
            SMEVALS_MODEL: slot.model,
            SMEVALS_PROMPT: fixture.prompt,
          };
          const exits = await Promise.all([
            runInnerRunner(slot.arm, {
              argv: [],
              env: runnerEnv,
              repoRoot: REPO_ROOT,
              writeStdout: () => {},
            }),
            runInnerRunner(slot.arm, {
              argv: [],
              env: runnerEnv,
              repoRoot: REPO_ROOT,
              writeStdout: () => {},
            }),
          ]);
          expect(exits.sort()).toEqual([0, 2]);
          await _writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: 0,
            outputText: "completed\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(raceDispatches).toBe(1);

      await expect(
        runInner({
          slot,
          runs: raceRuns,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          uvPythonInstallDir: "relative/invalid/python",
          runProcess: async () => {
            throw new Error("must not run process");
          },
        }),
      ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
