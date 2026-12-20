import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import type { Attempt, ReasonCode } from "../evidence/schemas.ts";
import { loadFixture, stagePublicFixture } from "../fixtures/fixtures.ts";
import type { Fixture, InnerFixtureId } from "../fixtures/fixtures.ts";
import { snapshotFixture } from "../innerGrade/innerGrade.ts";
import { SLOT_SCHEMA } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { runSlot } from "../supervisor/supervisor.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import { startControlServer } from "./controlServer.ts";
import { DEFAULT_GRADER_NAME, DEFAULT_REPO_ROOT } from "./innerTypes.ts";
import type {
  ControlServerHandle,
  RunInnerOptions,
  SmevalsGradeRecord,
} from "./innerTypes.ts";
import {
  assembleInnerAttempt,
  readSmevalsGradeYaml,
  readSmevalsRunYaml,
  reconcileNativeGrade,
} from "./reconcile.ts";
import {
  runTrackedNativeProcess,
  spawnNativeProcess,
} from "./smevalsCli/nativeProcessRunnerHelpers.ts";
import {
  assertAbsoluteCanonicalDir,
  buildSmevalsRunArgv,
  buildSmevalsToolEnv,
  getInnerToolingPaths,
} from "./smevalsCli/smevalsCli.ts";
import { recoverMissingInnerGrade } from "./smevalsRecovery.ts";

export { runInnerRunner } from "./controlServer.ts";
export type {
  BuildSmevalsRunArgvOptions,
  BuildSmevalsToolEnvOptions,
  NativeProcessInvocation,
  NativeProcessResult,
  NativeProcessRunner,
  RecoverMissingGradeOptions,
  RunInnerOptions,
  RunInnerRunnerOptions,
  RunNativeSmevalsReportOptions,
  SmevalsReportCounts,
} from "./innerTypes.ts";
export {
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  buildSmevalsRunArgv,
  buildSmevalsToolEnv,
} from "./smevalsCli/smevalsCli.ts";
export {
  extractSmevalsReportCounts,
  recoverMissingInnerGrade,
  runNativeSmevalsReport,
} from "./smevalsRecovery.ts";

/** Snapshots a stopped inner container or degrades to `stop_unconfirmed`. */
async function _snapshotStoppedInner(
  options: Readonly<RunInnerOptions>,
  fixtureId: InnerFixtureId,
  containerId: string,
  runDir: string,
  result: Readonly<RunSlotResult>,
): Promise<RunSlotResult> {
  if (!result.stopConfirmed) {
    return result;
  }
  try {
    await snapshotFixture({
      id: fixtureId,
      containerId,
      runDir,
      supervisorDriver: options.slotOptions?.driver,
      repoRoot: options.repoRoot,
    });
    return result;
  } catch {
    return {
      ...result,
      stopConfirmed: false,
      failureReasons: [
        ...new Set<ReasonCode>([...result.failureReasons, "stop_unconfirmed"]),
      ],
    };
  }
}

/** Default slot executor composing fixture staging, runSlot, and snapshot. */
async function _defaultExecuteInnerSlot(
  options: Readonly<RunInnerOptions>,
  slot: Readonly<Slot>,
  fixture: Readonly<Fixture>,
  runDir: string,
): Promise<RunSlotResult> {
  if (options.containerId === undefined) {
    throw new Error(
      "containerId is required when executeSlot is not supplied.",
    );
  }
  if (options.containerWorkDir !== undefined) {
    await stagePublicFixture({
      fixture,
      destination: options.containerWorkDir,
    });
    if (options.syncFixtureToContainer !== undefined) {
      await options.syncFixtureToContainer({
        fixture,
        stagedHostDir: options.containerWorkDir,
        containerId: options.containerId,
      });
    }
  }
  const result = await runSlot({
    ...options.slotOptions,
    signal: options.signal ?? options.slotOptions?.signal,
    slot,
    containerId: options.containerId,
    input: Buffer.from(fixture.prompt, "utf8"),
    startNs: process.hrtime.bigint(),
    repoRoot: options.repoRoot,
  });
  return _snapshotStoppedInner(
    options,
    fixture.id,
    options.containerId,
    runDir,
    result,
  );
}

type ReconcileCompletedRunOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  evalDir: string;
  canonicalRuns: string;
  runDir: string;
  uvPythonInstallDir?: string;
  slotResult: Readonly<RunSlotResult>;
};

/** Reads `grade.yaml`, invoking native grade recovery once when absent. */
async function _readOrRecoverInnerGrade(
  context: Readonly<ReconcileCompletedRunOptions>,
): Promise<SmevalsGradeRecord | undefined> {
  const existing = await readSmevalsGradeYaml(context.runDir);
  if (
    existing !== undefined ||
    context.options.autoRecoverMissingGrade === false
  ) {
    return existing;
  }
  await recoverMissingInnerGrade({
    evalDir: context.evalDir,
    runsDir: context.canonicalRuns,
    runDir: context.runDir,
    uvCacheDir: context.options.uvCacheDir,
    uvPythonInstallDir: context.uvPythonInstallDir,
    uvToolDir: context.options.uvToolDir,
    toolPath: context.options.toolPath,
    dockerHost: context.options.dockerHost,
    graderImageDigest: context.options.graderImageDigest,
    stagedNode: context.options.stagedNode,
    signal: context.options.signal,
    onTeardownRegistered: context.options.onTeardownRegistered,
    runProcess: context.options.runProcess,
  });
  return readSmevalsGradeYaml(context.runDir);
}

/** Reads `run.yaml`/`grade.yaml`, recovers if needed, and builds `Attempt`. */
async function _reconcileCompletedInnerRun(
  context: Readonly<ReconcileCompletedRunOptions>,
): Promise<Attempt> {
  const runRecord = await readSmevalsRunYaml(context.runDir);
  const gradeRecord = await _readOrRecoverInnerGrade(context);
  const relativeRun = relative(context.canonicalRuns, context.runDir)
    .split(sep)
    .join("/");
  const nativeRunId = `smevals-${sha256Hex(relativeRun).slice(0, 16)}`;
  const nativeGradeId =
    gradeRecord === undefined
      ? null
      : `grade-${sha256Hex(`${relativeRun}/${DEFAULT_GRADER_NAME}`).slice(0, 16)}`;
  const grade = reconcileNativeGrade({
    execution: context.slotResult.execution,
    gradeRecord,
    nativeRunId,
    nativeGradeId,
  });
  return assembleInnerAttempt({
    options: context.options,
    slot: context.slot,
    fixture: context.fixture,
    slotResult: context.slotResult,
    grade,
    runRecord,
  });
}

type RunSmevalsCliOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  evalDir: string;
  canonicalRuns: string;
  emptyHome: string;
  dockerHost?: string;
  uvPythonInstallDir?: string;
  control: Readonly<ControlServerHandle>;
};

/** Builds the sterile environment map for an inner `smevals run` call. */
function _buildInnerRunToolEnv(
  context: Readonly<RunSmevalsCliOptions>,
): Record<string, string> {
  return buildSmevalsToolEnv({
    emptyHome: context.emptyHome,
    uvCacheDir:
      context.options.uvCacheDir ?? join(context.emptyHome, "uv-cache"),
    uvPythonInstallDir: context.uvPythonInstallDir,
    uvToolDir: context.options.uvToolDir,
    path: context.options.toolPath,
    dockerHost: context.dockerHost,
    controlSocket: context.control.socketPath,
    controlToken: context.control.token,
    runsDir: context.canonicalRuns,
    graderImageDigest: context.options.graderImageDigest,
    graderContainersFile: join(context.emptyHome, "grader-containers.txt"),
    graderStagingDirsFile: join(context.emptyHome, "grader-staging-dirs.txt"),
    stagedNode: context.options.stagedNode,
  });
}

/** Executes `uvx --offline smevals@0.2.0 run` and requires dispatch. */
async function _invokeSmevalsAndCollect(
  context: Readonly<RunSmevalsCliOptions>,
): Promise<{ runDir: string; slotResult: RunSlotResult }> {
  await runTrackedNativeProcess({
    runner: context.options.runProcess ?? spawnNativeProcess,
    abortLabel: "Inner smevals run",
    onTeardownRegistered: context.options.onTeardownRegistered,
    invocation: {
      command: "uvx",
      argv: buildSmevalsRunArgv({
        evalDir: context.evalDir,
        arm: context.slot.arm,
        task: context.fixture.id,
        runsDir: context.canonicalRuns,
      }),
      cwd: context.evalDir,
      env: _buildInnerRunToolEnv(context),
      signal: context.options.signal,
    },
  });
  const state = context.control.getState();
  if (!state.dispatched || !state.runDir || !state.slotResult) {
    throw new Error(
      "Inner smevals run did not complete a validated slot dispatch.",
    );
  }
  return { runDir: state.runDir, slotResult: state.slotResult };
}

/** Prepares validated inner slot context, control server, and sterile HOME. */
async function _prepareInnerExecution(options: Readonly<RunInnerOptions>) {
  const slot = SLOT_SCHEMA.parse(options.slot);
  if (slot.tier !== "inner") {
    throw new Error(
      `runInner requires an inner slot, got tier '${slot.tier}'.`,
    );
  }
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const evalDir = join(await realpath(repoRoot), "evals", "magpie", "inner");
  const [canonicalRuns, fixture, tooling] = await Promise.all([
    assertAbsoluteCanonicalDir(options.runs, "runs root"),
    loadFixture(slot.task, repoRoot),
    getInnerToolingPaths(options),
  ]);
  const [control, emptyHome] = await Promise.all([
    startControlServer({
      slot,
      fixture,
      canonicalRuns,
      executeSlot:
        options.executeSlot ??
        ((context) => {
          return _defaultExecuteInnerSlot(
            options,
            slot,
            fixture,
            context.runDir,
          );
        }),
    }),
    realpath(await mkdtemp(join(tmpdir(), "magpie-smevals-home-"))),
  ]);
  return {
    slot,
    evalDir,
    canonicalRuns,
    fixture,
    control,
    emptyHome,
    dockerHost: tooling.dockerHost,
    uvPythonInstallDir: tooling.uvPythonInstallDir,
  };
}

/**
 * Drives one immutable `uvx --offline smevals@0.2.0 run` invocation for one
 * scheduled inner slot via a private per-slot control channel, reconciles both
 * `run.yaml` and `grades/default/grade.yaml` with parent telemetry even on
 * nonzero CLI exit, and optionally recovers a missing grade without
 * `--regrade`.
 *
 * @param options Scheduled inner `slot`, private `runs` root, and overrides.
 * @returns Schema-validated sanitized `Attempt` record.
 */
export async function runInner(
  options: Readonly<RunInnerOptions>,
): Promise<Attempt> {
  const prepared = await _prepareInnerExecution(options);
  try {
    const dispatched = await _invokeSmevalsAndCollect({
      options,
      ...prepared,
    });
    return await _reconcileCompletedInnerRun({
      options,
      slot: prepared.slot,
      fixture: prepared.fixture,
      evalDir: prepared.evalDir,
      canonicalRuns: prepared.canonicalRuns,
      runDir: dispatched.runDir,
      uvPythonInstallDir: prepared.uvPythonInstallDir,
      slotResult: dispatched.slotResult,
    });
  } finally {
    await prepared.control.close();
    await rm(prepared.emptyHome, { recursive: true, force: true });
  }
}
