import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Attempt, Execution } from "../evidence/schemas.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import {
  createOuterNativeTracker,
  spawnHarborProcess,
} from "./harborProcess.ts";
import type { OuterNativeProcessTracker } from "./harborProcess.ts";
import { readNativeTrialEvidence } from "./nativeEvidence.ts";
import {
  confirmOuterProjectContainersDeleted,
  sanitizeHarborComposeProjectName,
} from "./outerDocker.ts";
import {
  buildHarborRunArgv,
  buildHarborToolEnv,
  getExpectedImageDigestFromManifest,
  stripHarborCanary,
  verifyOuterJobConfig,
} from "./outerManifest.ts";
import { assembleOuterAttempt, reconcileOuterGrade } from "./outerReconcile.ts";
import { prepareOuterRun } from "./outerPrep.ts";
import type { PreparedOuterRun } from "./outerPrep.ts";
import type {
  BuildHarborRunArgvOptions,
  BuildHarborToolEnvOptions,
  ConfirmOuterProjectDeletedContext,
  OuterControlClientRequest,
  OuterProcessInvocation,
  OuterProcessResult,
  OuterProcessRunner,
  OuterTeardownMetadata,
  RunOuterOptions,
  SpawnHarborProcessOptions,
  VerifierTestCounts,
  VerifyOuterJobConfigOptions,
} from "./outerTypes.ts";
import { parseVerifierTestCounts } from "./verifierParse.ts";

export type {
  BuildHarborRunArgvOptions,
  BuildHarborToolEnvOptions,
  ConfirmOuterProjectDeletedContext,
  OuterControlClientRequest,
  OuterProcessInvocation,
  OuterProcessResult,
  OuterProcessRunner,
  OuterTeardownMetadata,
  RunOuterOptions,
  SpawnHarborProcessOptions,
  VerifierTestCounts,
  VerifyOuterJobConfigOptions,
};

export {
  buildHarborRunArgv,
  buildHarborToolEnv,
  confirmOuterProjectContainersDeleted,
  getExpectedImageDigestFromManifest,
  parseVerifierTestCounts,
  sanitizeHarborComposeProjectName,
  spawnHarborProcess,
  stripHarborCanary,
  verifyOuterJobConfig,
};

type OuterProjectConfirmer = {
  shouldConfirm: boolean;
  confirm: () => Promise<void>;
};

/** Builds the `uvx` process invocation for one prepared Harbor run. */
function _buildHarborInvocation(
  options: Readonly<RunOuterOptions>,
  prepared: Readonly<PreparedOuterRun>,
  signal: AbortSignal,
): OuterProcessInvocation {
  return {
    command: "uvx",
    argv: buildHarborRunArgv({
      taskDir: prepared.canonicalTaskDir,
      arm: prepared.slot.arm,
      jobConfig: prepared.jobConfigPath,
      jobName: prepared.jobName,
      jobsDir: prepared.canonicalJobs,
    }),
    cwd: prepared.outerDir,
    env: buildHarborToolEnv({
      emptyHome: prepared.emptyHome,
      uvCacheDir: options.uvCacheDir ?? join(prepared.emptyHome, "uv-cache"),
      uvPythonInstallDir: prepared.uvPythonInstallDir,
      uvToolDir: options.uvToolDir,
      moduleRoot: prepared.outerDir,
      controlSocket: prepared.control.socketPath,
      controlToken: prepared.control.token,
      instructionSha256: prepared.expectedStrippedSha256,
      taskImage: options.taskImage,
      supervisorImage: options.supervisorImage,
      stagedRuntime: options.stagedRuntime,
      stagedNode: options.stagedNode,
      relayPort: prepared.relayPort,
      relayToken: prepared.relayToken,
      outerSlotId: prepared.outerProjectToken,
      path: options.toolPath,
      dockerHost: prepared.dockerHost,
    }),
    signal,
  };
}

/** Builds a memoized project deletion confirmer for live/injected runs. */
function _createOuterProjectConfirmer(
  options: Readonly<RunOuterOptions>,
  prepared: Readonly<PreparedOuterRun>,
): OuterProjectConfirmer {
  const shouldConfirm =
    options.confirmOuterProjectDeleted !== undefined ||
    options.runProcess === undefined;
  let pending: Promise<void> | undefined;
  return {
    shouldConfirm,
    confirm: () => {
      if (!shouldConfirm) {
        return Promise.resolve();
      }
      if (pending === undefined) {
        const confirm =
          options.confirmOuterProjectDeleted ??
          confirmOuterProjectContainersDeleted;
        pending = confirm({
          slotToken: prepared.outerProjectToken,
          jobName: prepared.jobName,
          jobsDir: prepared.canonicalJobs,
          containerId: prepared.control.getState().containerId,
          dockerHost: prepared.dockerHost,
          toolPath: options.toolPath,
        });
      }
      return pending;
    },
  };
}

/** Runs one teardown pass confirming creator exit, stop/absence, and close. */
async function _runSharedOuterTeardownOnce(
  prepared: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  projectConfirmer: Readonly<OuterProjectConfirmer>,
  hasReturnedAttempt: () => boolean,
): Promise<void> {
  tracker.requestTeardown();
  await tracker.getSettled().catch(() => {});
  const creatorsStopped = tracker.areCreatorsStopped();
  try {
    const skipUnconfirmedFakeStop =
      hasReturnedAttempt() &&
      !projectConfirmer.shouldConfirm &&
      prepared.control.getState().slotResult?.stopConfirmed === false;
    let stopError: unknown;
    if (!skipUnconfirmedFakeStop) {
      try {
        await prepared.control.abortAndStop();
      } catch (error: unknown) {
        stopError = error;
      }
    }
    if (!creatorsStopped) {
      await projectConfirmer.confirm().catch(() => {});
      throw createBoundaryFaultError({
        faultCode: "stop_unconfirmed",
        resourceId: "outer-native:creators",
        retryHint:
          "Confirm all Harbor native creator processes have exited before releasing the machine lock.",
      });
    }
    if (projectConfirmer.shouldConfirm) {
      await projectConfirmer.confirm();
      return;
    }
    if (stopError !== undefined) {
      throw stopError;
    }
  } finally {
    await prepared.control.close();
  }
}

/** Builds ONE single-flight idempotent teardown shared by finally/caller. */
function _createHarborTeardown(
  prepared: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  projectConfirmer: Readonly<OuterProjectConfirmer>,
  hasReturnedAttempt: () => boolean,
): () => Promise<void> {
  let teardownPromise: Promise<void> | undefined;
  return () => {
    tracker.requestTeardown();
    if (teardownPromise === undefined) {
      teardownPromise = _runSharedOuterTeardownOnce(
        prepared,
        tracker,
        projectConfirmer,
        hasReturnedAttempt,
      );
    }
    return teardownPromise;
  };
}

/** Runs `uvx --offline harbor@0.30.0 run` and requires validated dispatch. */
async function _invokeHarborRun(
  options: Readonly<RunOuterOptions>,
  prepared: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  teardown: () => Promise<void>,
): Promise<{
  slotResult: RunSlotResult;
  nativeCancelled: boolean;
  processResult: OuterProcessResult;
}> {
  const runner = options.runProcess ?? spawnHarborProcess;
  await options.onTeardownRegistered?.(teardown, {
    outerProjectToken: prepared.outerProjectToken,
    jobName: prepared.jobName,
  });
  if (tracker.isTeardownRequested() || tracker.signal.aborted) {
    throw new Error("Outer Harbor trial aborted before launch.");
  }
  const runPromise = runner(
    _buildHarborInvocation(options, prepared, tracker.signal),
  );
  tracker.trackRun(runPromise);
  const processResult = await runPromise;
  const state = prepared.control.getState();
  await state.inFlightRun?.catch(() => {});
  if (!state.dispatched || state.slotResult === undefined) {
    throw new Error(
      "Outer Harbor trial did not complete a validated supervisor dispatch.",
    );
  }
  return {
    slotResult: state.slotResult,
    nativeCancelled: state.nativeCancelled,
    processResult,
  };
}

/** Runs Harbor, reads native trial evidence, and assembles the attempt. */
async function _executeAndReconcileOuter(
  options: Readonly<RunOuterOptions>,
  prepared: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  teardown: () => Promise<void>,
): Promise<Attempt> {
  const dispatched = await _invokeHarborRun(
    options,
    prepared,
    tracker,
    teardown,
  );
  const trial = await readNativeTrialEvidence(
    prepared.canonicalJobs,
    prepared.jobName,
    prepared.slot,
    prepared.expectedHarborRef,
  );
  const nativeTimeout = trial.nativeAgentTimeout || dispatched.nativeCancelled;
  const execution: Execution = {
    ...dispatched.slotResult.execution,
    nativeTimeout,
    terminalReason:
      nativeTimeout &&
      dispatched.slotResult.execution.supervisorTimeout !== true
        ? "native_timeout"
        : dispatched.slotResult.execution.terminalReason,
  };
  const grade = reconcileOuterGrade(execution, trial, dispatched.processResult);
  return assembleOuterAttempt({
    options,
    slot: prepared.slot,
    instructionBytes: prepared.instructionBytes,
    instructionSha256: prepared.instructionSha256,
    verifierHash: prepared.verifierHash,
    slotResult: dispatched.slotResult,
    execution,
    grade,
  });
}

/** Runs shared teardown, detaches parent abort, and removes empty HOME. */
async function _cleanupOuterRun(
  teardown: () => Promise<void>,
  tracker: Readonly<OuterNativeProcessTracker>,
  emptyHome: string,
): Promise<unknown> {
  let teardownError: unknown;
  try {
    await teardown();
  } catch (error: unknown) {
    teardownError = error;
  }
  tracker.detachParentAbort();
  await rm(emptyHome, { recursive: true, force: true });
  return teardownError;
}

/**
 * Bridges one sealed `uvx --offline harbor@0.30.0 run` trial to the host
 * supervisor, validates local job/compose pins and canary-stripped/raw
 * instruction hashes, gates verifier access on confirmed shutdown and relay
 * revocation, reconciles native trial results/reward/counts even after failure
 * or timeout, and keeps reward after agent timeout diagnostic only.
 *
 * @param options Scheduled outer `slot`, staged `taskDir`, private `jobs` dir.
 * @returns Schema-validated sanitized `Attempt` record.
 */
export async function runOuter(
  options: Readonly<RunOuterOptions>,
): Promise<Attempt> {
  const prepared = await prepareOuterRun(options);
  const projectConfirmer = _createOuterProjectConfirmer(options, prepared);
  const tracker = createOuterNativeTracker(
    options.signal ?? options.slotOptions?.signal,
  );
  let primaryError: unknown;
  let hasPrimaryError = false;
  let teardownError: unknown;
  let attempt: Attempt | undefined;
  const teardown = _createHarborTeardown(
    prepared,
    tracker,
    projectConfirmer,
    () => {
      return attempt !== undefined;
    },
  );
  try {
    attempt = await _executeAndReconcileOuter(
      options,
      prepared,
      tracker,
      teardown,
    );
  } catch (error: unknown) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    teardownError = await _cleanupOuterRun(
      teardown,
      tracker,
      prepared.emptyHome,
    );
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
  if (teardownError !== undefined) {
    throw teardownError;
  }
  return attempt!;
}
