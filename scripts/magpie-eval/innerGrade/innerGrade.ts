import { EVAL_NODE_PATH } from "../barePi/barePi.ts";
import type { Grade } from "../evidence/schemas.ts";
import { loadFixture } from "../fixtures/fixtures.ts";
import { runInOfflineDockerGrader } from "./dockerGrader/dockerGrader.ts";
import { assertSafeDockerBindPath } from "./dockerGrader/gradingResourceTrackingHelpers.ts";
import {
  CHECKER_ENV_SCHEMA,
  DEFAULT_GRADING_CEILING_MS,
  GRADER_CONTAINERS_FILE_ENV,
  GRADER_STAGING_DIRS_FILE_ENV,
  GRADER_STAGING_ROOT_ENV,
} from "./innerGradeTypes.ts";
import type {
  CheckerExecutionResult,
  GradeFixtureOptions,
  RunInnerCheckerOptions,
} from "./innerGradeTypes.ts";
import { readVerifiedSnapshot } from "./snapshot.ts";
import {
  buildIncompleteGrade,
  buildScopeViolationGrade,
  classifyContainerResult,
} from "./tapGrade.ts";
import { assertAbsoluteCanonicalDir } from "./treeInspect.ts";

export {
  appendBoundedStreamChunk,
  finalizeBoundedStream,
} from "./dockerGrader/boundedUtf8StreamHelpers.ts";
export { buildGradingContainerArgv } from "./dockerGrader/dockerGrader.ts";
export {
  DEFAULT_GRADING_CEILING_MS,
  MAX_GRADING_STREAM_BYTES,
  SNAPSHOT_DIR_NAME,
} from "./innerGradeTypes.ts";
export type {
  BoundedStreamBuffer,
  BuildGradingContainerArgvOptions,
  CheckerExecutionResult,
  ContainerTreeEntry,
  ContainerTreeInspection,
  GradeContainerInvocation,
  GradeContainerResult,
  GradeContainerRunner,
  GradeFixtureOptions,
  RunInnerCheckerOptions,
  ScopeViolationCode,
  SnapshotDriver,
  SnapshotFixtureOptions,
  TapSummary,
} from "./innerGradeTypes.ts";
export { snapshotFixture } from "./snapshot.ts";
export { parseNodeTapOutput } from "./tapGrade.ts";
export {
  CONTAINER_TREE_INSPECT_SCRIPT,
  inspectLocalDirectoryTree,
} from "./treeInspect.ts";

/**
 * Validates optional host bind paths (`nodeBinDirHost`, `stagingMountRoot`).
 */
async function _validateOptionalHostBindPaths(
  options: Readonly<GradeFixtureOptions>,
): Promise<string | undefined> {
  if (options.stagingMountRoot !== undefined) {
    assertSafeDockerBindPath(options.stagingMountRoot, "stagingMountRoot");
  }
  if (options.nodeBinDirHost === undefined) {
    return undefined;
  }
  assertSafeDockerBindPath(options.nodeBinDirHost, "nodeBinDirHost");
  return assertAbsoluteCanonicalDir(options.nodeBinDirHost, "nodeBinDirHost");
}

/**
 * Grades a validated inner snapshot offline inside a fresh isolated grading
 * container with hidden tests introduced only there, enforcing a single 60 s
 * ceiling and distinguishing hanging submissions from grader/collection faults.
 *
 * @param options Fixture ID, runDir, and optional runner/timeout overrides.
 * @returns Schema-validated `Grade` record.
 */
export async function gradeFixture(
  options: Readonly<GradeFixtureOptions>,
): Promise<Grade> {
  const nativeRunId = options.nativeRunId ?? null;
  const nativeGradeOrTrialId = options.nativeGradeOrTrialId ?? null;
  const validatedNodeBinDir = await _validateOptionalHostBindPaths(options);
  const fixture = await loadFixture(options.id, options.repoRoot);
  const loaded = await readVerifiedSnapshot(options.runDir, fixture);
  if (!loaded.ok) {
    return buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "grader_failed",
      verifierStatus: "missing",
    });
  }
  if (!loaded.record.scopeValid || loaded.submissionBytes === undefined) {
    return buildScopeViolationGrade(nativeRunId, nativeGradeOrTrialId);
  }
  const runner = options.runner ?? runInOfflineDockerGrader;
  const result = await runner({
    fixture,
    runDir: options.runDir,
    submissionBytes: loaded.submissionBytes,
    submissionMode: loaded.record.submissionMode,
    timeoutMs: options.timeoutMs ?? DEFAULT_GRADING_CEILING_MS,
    imageDigest: options.imageDigest,
    nodePathInContainer: options.nodePathInContainer ?? EVAL_NODE_PATH,
    nodeBinDirHost: validatedNodeBinDir,
    containersFile: options.containersFile,
    stagingDirsFile: options.stagingDirsFile,
    stagingMountRoot: options.stagingMountRoot,
    signal: options.signal,
  });
  return classifyContainerResult({
    fixtureId: fixture.id,
    result,
    agentTimedOut: options.agentTimedOut ?? false,
    nativeRunId,
    nativeGradeOrTrialId,
  });
}

/**
 * Formats a validated `Grade` into the smevals checker JSON payload (score 0/1
 * only when complete, numeric/boolean metrics, safe tags) and exit status.
 *
 * @param grade Schema-validated `Grade` record.
 * @returns Exit code (`0` pass, `1` complete fail, `2` incomplete) and payload.
 */
export function formatCheckerResult(
  grade: Readonly<Grade>,
): CheckerExecutionResult {
  const scopeValid = !grade.reasonCodes.includes("scope_violation");
  const timedOut = grade.verifierStatus === "timeout";
  const metrics: Record<string, number | boolean> = {
    complete: grade.complete,
    scope_valid: scopeValid,
    timed_out: timedOut,
    ...(grade.collected.status === "observed"
      ? { tests_collected: grade.collected.value }
      : {}),
    ...(grade.passed.status === "observed"
      ? { tests_passed: grade.passed.value }
      : {}),
    ...(grade.failed.status === "observed"
      ? { tests_failed: grade.failed.value }
      : {}),
  };
  if (!grade.complete) {
    return {
      exitCode: 2,
      payload: { metrics, tags: [...grade.reasonCodes] },
    };
  }
  if (grade.outcome === "pass" && grade.reward === 1) {
    return {
      exitCode: 0,
      payload: { score: 1, metrics, tags: [...grade.reasonCodes] },
    };
  }
  return {
    exitCode: 1,
    payload: { score: 0, metrics, tags: [...grade.reasonCodes] },
  };
}

/** Builds a structured incomplete checker error result (exit 2, no score). */
function _checkerIncompleteError(): CheckerExecutionResult {
  return {
    exitCode: 2,
    payload: {
      metrics: { complete: false, scope_valid: false, timed_out: false },
      tags: ["grader_failed"],
    },
  };
}

/**
 * Entry logic for the no-argument smevals checker
 * `evals/magpie/inner/graders/check.mjs`. Validates `argv`, `SMEVALS_RUN_DIR`,
 * and `SMEVALS_TASK` before grading.
 *
 * @param options CLI args, environment map, and optional runner overrides.
 * @returns Checker exit code and safe JSON payload (no submission bytes).
 */
export async function runInnerChecker(
  options: Readonly<RunInnerCheckerOptions>,
): Promise<CheckerExecutionResult> {
  if (options.argv.length > 0) {
    return _checkerIncompleteError();
  }
  const parsedEnv = CHECKER_ENV_SCHEMA.safeParse({
    runDir: options.env.SMEVALS_RUN_DIR,
    task: options.env.SMEVALS_TASK,
    fixture: options.env.SMEVALS_TASK_FIXTURE,
    imageDigest: options.imageDigest ?? options.env.MAGPIE_INNER_GRADER_IMAGE,
    nodeBinDirHost: options.nodeBinDirHost ?? options.env.MAGPIE_STAGED_NODE,
    containersFile:
      options.containersFile ?? options.env[GRADER_CONTAINERS_FILE_ENV],
    stagingDirsFile:
      options.stagingDirsFile ?? options.env[GRADER_STAGING_DIRS_FILE_ENV],
    stagingMountRoot:
      options.stagingMountRoot ?? options.env[GRADER_STAGING_ROOT_ENV],
  });
  if (
    !parsedEnv.success ||
    (parsedEnv.data.fixture !== undefined &&
      parsedEnv.data.fixture !== parsedEnv.data.task)
  ) {
    return _checkerIncompleteError();
  }
  try {
    const grade = await gradeFixture({
      id: parsedEnv.data.task,
      runDir: parsedEnv.data.runDir,
      runner: options.runner,
      timeoutMs: options.timeoutMs,
      imageDigest: parsedEnv.data.imageDigest,
      nodeBinDirHost: parsedEnv.data.nodeBinDirHost,
      containersFile: parsedEnv.data.containersFile,
      stagingDirsFile: parsedEnv.data.stagingDirsFile,
      stagingMountRoot: parsedEnv.data.stagingMountRoot,
      signal: options.signal,
      repoRoot: options.repoRoot,
    });
    return formatCheckerResult(grade);
  } catch {
    return _checkerIncompleteError();
  }
}
