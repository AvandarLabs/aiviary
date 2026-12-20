import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SNAPSHOT_DIR_NAME } from "../innerGrade/innerGrade.ts";
import { pathExistsNoFollow } from "../shared/fsNoFollow.ts";
import { DEFAULT_GRADER_NAME } from "./innerTypes.ts";
import type {
  RecoverMissingGradeOptions,
  RunNativeSmevalsReportOptions,
  SmevalsReportCounts,
} from "./innerTypes.ts";
import {
  runTrackedNativeProcess,
  spawnNativeProcess,
} from "./smevalsCli/nativeProcessRunnerHelpers.ts";
import {
  assertAbsoluteCanonicalDir,
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  buildSmevalsToolEnv,
  getInnerToolingPaths,
} from "./smevalsCli/smevalsCli.ts";

/** Checks whether `runDir` is missing a grade while inputs are intact. */
async function _canRecoverMissingGrade(canonicalRun: string): Promise<boolean> {
  const gradePath = join(
    canonicalRun,
    "grades",
    DEFAULT_GRADER_NAME,
    "grade.yaml",
  );
  if (await pathExistsNoFollow(gradePath)) {
    return false;
  }
  const [hasRunYaml, hasSnapshot] = await Promise.all([
    pathExistsNoFollow(join(canonicalRun, "run.yaml")),
    pathExistsNoFollow(join(canonicalRun, SNAPSHOT_DIR_NAME, "snapshot.json")),
  ]);
  return hasRunYaml && hasSnapshot;
}

/** Builds the sterile environment map for native `smevals grade` recovery. */
function _buildGradeRecoveryToolEnv(
  options: Readonly<RecoverMissingGradeOptions>,
  emptyHome: string,
  tooling: Readonly<{ dockerHost?: string; uvPythonInstallDir?: string }>,
): Record<string, string> {
  return buildSmevalsToolEnv({
    emptyHome,
    uvCacheDir: options.uvCacheDir ?? join(emptyHome, "uv-cache"),
    uvPythonInstallDir: tooling.uvPythonInstallDir,
    uvToolDir: options.uvToolDir,
    path: options.toolPath,
    dockerHost: tooling.dockerHost,
    graderImageDigest: options.graderImageDigest,
    graderContainersFile: join(emptyHome, "grader-containers.txt"),
    graderStagingDirsFile: join(emptyHome, "grader-staging-dirs.txt"),
    stagedNode: options.stagedNode,
  });
}

/**
 * Recovers a missing grade from intact private inputs using native
 * `uvx --offline smevals@0.2.0 grade` (never `--regrade`, never overwrites
 * an existing `grades/default/grade.yaml`).
 *
 * @param options Eval dir, runs dir, target runDir, and optional runner.
 * @returns `true` if recovery invoked native `grade`, `false` if skipped.
 */
export async function recoverMissingInnerGrade(
  options: Readonly<RecoverMissingGradeOptions>,
): Promise<boolean> {
  const canonicalRun = await assertAbsoluteCanonicalDir(
    options.runDir,
    "runDir",
  );
  if (!(await _canRecoverMissingGrade(canonicalRun))) {
    return false;
  }
  const tooling = await getInnerToolingPaths(options);
  const emptyHome = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-smevals-home-")),
  );
  try {
    await runTrackedNativeProcess({
      runner: options.runProcess ?? spawnNativeProcess,
      abortLabel: "Inner smevals grade recovery",
      onTeardownRegistered: options.onTeardownRegistered,
      invocation: {
        command: "uvx",
        argv: buildSmevalsGradeArgv({
          evalDir: options.evalDir,
          runsDir: options.runsDir,
        }),
        cwd: options.evalDir,
        env: _buildGradeRecoveryToolEnv(options, emptyHome, tooling),
        signal: options.signal,
      },
    });
    return true;
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
}

/**
 * Extracts only allowlisted numeric summary counts (`graded`, `failed`,
 * `ungraded`, `stale`) from `smevals report` output.
 *
 * @param reportStdout Raw stdout produced by `smevals report`.
 * @returns Allowlisted numeric counts.
 */
export function extractSmevalsReportCounts(
  reportStdout: string,
): SmevalsReportCounts {
  const gradedMatch =
    /-\s+Graded:\s+([0-9]+)\s+runs\s+\(([0-9]+)\s+failed,\s+([0-9]+)\s+ungraded\)/.exec(
      reportStdout,
    );
  if (gradedMatch === null) {
    throw new Error("Unable to parse allowlisted counts from smevals report.");
  }
  const staleMatch =
    /([0-9]+)\s+of\s+[0-9]+\s+grades\s+came\s+from\s+an\s+older\s+version/.exec(
      reportStdout,
    );
  return {
    graded: Number.parseInt(gradedMatch[1] ?? "0", 10),
    failed: Number.parseInt(gradedMatch[2] ?? "0", 10),
    ungraded: Number.parseInt(gradedMatch[3] ?? "0", 10),
    stale: staleMatch === null ? 0 : Number.parseInt(staleMatch[1] ?? "0", 10),
  };
}

/**
 * Runs native `uvx --offline smevals@0.2.0 report` before removing scratch
 * inputs and returns only allowlisted numeric counts.
 *
 * @param options Eval dir, runs dir, and optional process runner.
 * @returns Allowlisted numeric report counts.
 */
export async function runNativeSmevalsReport(
  options: Readonly<RunNativeSmevalsReportOptions>,
): Promise<SmevalsReportCounts> {
  const { uvPythonInstallDir } = await getInnerToolingPaths({
    uvPythonInstallDir: options.uvPythonInstallDir,
    runProcess: options.runProcess,
  });
  const emptyHome = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-smevals-report-")),
  );
  try {
    const result = await runTrackedNativeProcess({
      runner: options.runProcess ?? spawnNativeProcess,
      abortLabel: "Native smevals report",
      onTeardownRegistered: options.onTeardownRegistered,
      invocation: {
        command: "uvx",
        argv: buildSmevalsReportArgv({
          evalDir: options.evalDir,
          runsDir: options.runsDir,
        }),
        cwd: options.evalDir,
        env: buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir: options.uvCacheDir ?? join(emptyHome, "uv-cache"),
          uvPythonInstallDir,
          uvToolDir: options.uvToolDir,
          path: options.toolPath,
          dockerHost: options.dockerHost,
        }),
        signal: options.signal,
      },
    });
    if (result.exitCode !== 0) {
      throw new Error("Native smevals report exited nonzero.");
    }
    return extractSmevalsReportCounts(result.stdout);
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
}
