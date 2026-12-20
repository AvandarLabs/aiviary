import { spawn } from "node:child_process";
import {
  ensureRecordedGradingContainersRemoved,
  ensureRecordedGradingStagingDirsRemoved,
} from "../../innerGrade/dockerGrader/gradingResourceTrackingHelpers.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../../shared/processGroupUtils/processGroupUtils.ts";
import {
  DEFAULT_CLI_TIMEOUT_MS,
  GRADER_CONTAINERS_FILE_ENV,
  GRADER_STAGING_DIRS_FILE_ENV,
  GRADER_STAGING_ROOT_ENV,
} from "../innerTypes.ts";
import type {
  NativeProcessInvocation,
  NativeProcessResult,
  NativeProcessRunner,
} from "../innerTypes.ts";

const ABORT_KILL_GRACE_MS = 2_000 as const;

type FinalizeNativeChildExitOptions = {
  child: ReturnType<typeof spawn>;
  invocation: Readonly<NativeProcessInvocation>;
  forceImmediateKill: boolean;
  onConfirmed: () => void;
  primaryError?: Error;
  reject: (reason: unknown) => void;
};

type NativeChildSettlementOptions = {
  child: ReturnType<typeof spawn>;
  invocation: Readonly<NativeProcessInvocation>;
  capture: Readonly<{ getOutput: () => { stdout: string; stderr: string } }>;
  cleanupTimers: () => void;
  resolvePromise: (result: NativeProcessResult) => void;
  reject: (reason: unknown) => void;
};

const CONFIRMED_CLEANUP_PRIMARY_ERRORS = new WeakSet<object>();

/** Wires timeout and `AbortSignal` termination timers onto a native child. */
function _bindNativeChildTimers(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
): () => void {
  let abortKillTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    signalProcessGroup({ child, signalName: "SIGTERM" });
    abortKillTimer = setTimeout(() => {
      signalProcessGroup({ child, signalName: "SIGKILL" });
    }, ABORT_KILL_GRACE_MS);
    abortKillTimer.unref();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    signalProcessGroup({ child, signalName: "SIGKILL" });
  }, DEFAULT_CLI_TIMEOUT_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    if (abortKillTimer !== undefined) {
      clearTimeout(abortKillTimer);
    }
    signal?.removeEventListener("abort", onAbort);
  };
}

/** Verifies recorded grading containers and staging directories are removed. */
async function _verifyRecordedGradingResources(
  invocation: Readonly<NativeProcessInvocation>,
): Promise<{ containersRemoved: boolean; stagingDirsRemoved: boolean }> {
  const containersFile = invocation.env[GRADER_CONTAINERS_FILE_ENV];
  const containersRemoved =
    containersFile === undefined
      ? true
      : await ensureRecordedGradingContainersRemoved({
          containersFile,
          env: invocation.env,
        });
  const stagingDirsFile = invocation.env[GRADER_STAGING_DIRS_FILE_ENV];
  const stagingMountRoot = invocation.env[GRADER_STAGING_ROOT_ENV];
  const stagingDirsRemoved =
    stagingDirsFile === undefined || !containersRemoved
      ? containersRemoved
      : await ensureRecordedGradingStagingDirsRemoved({
          stagingDirsFile,
          stagingMountRoot,
        });
  return { containersRemoved, stagingDirsRemoved };
}

/** Throws if recorded grading container or staging dir removal failed. */
function _assertRecordedGradingResourcesRemoved(
  resources: Readonly<{
    containersRemoved: boolean;
    stagingDirsRemoved: boolean;
  }>,
): void {
  if (!resources.containersRemoved) {
    throw new Error(
      "Nested grading container removal could not be confirmed after native process exit.",
    );
  }
  if (!resources.stagingDirsRemoved) {
    throw new Error(
      "Host grading staging directory removal could not be confirmed after grading container exit.",
    );
  }
}

/** Confirms group exit, grading container removal, and staging dir cleanup. */
async function _confirmNativeCleanup(
  child: ReturnType<typeof spawn>,
  invocation: Readonly<NativeProcessInvocation>,
  forceImmediateKill: boolean,
): Promise<void> {
  const groupExited = await ensureProcessGroupExited({
    child,
    forceImmediateKill,
    graceMs: invocation.cleanupGraceMs ?? ABORT_KILL_GRACE_MS,
    killConfirmMs: invocation.cleanupKillConfirmMs,
  });
  const resources = await _verifyRecordedGradingResources(invocation);
  if (!groupExited) {
    throw new Error(
      `Native process group ${child.pid ?? "unknown"} remained alive after SIGKILL cleanup.`,
    );
  }
  _assertRecordedGradingResourcesRemoved(resources);
}

/** Wraps an error or rejects with a cleanup-confirmation failure. */
function _toNativeCleanupError(
  cleanupError: unknown,
  primaryError?: Error,
): Error {
  const detail =
    cleanupError instanceof Error
      ? cleanupError.message
      : "cleanup confirmation failed";
  if (primaryError !== undefined) {
    return new Error(`${primaryError.message}; ${detail}`, {
      cause: primaryError,
    });
  }
  return cleanupError instanceof Error
    ? cleanupError
    : new Error("Native process cleanup confirmation failed.");
}

/** Captures UTF-8 stdout and stderr chunks from a spawned native child. */
function _captureNativeOutput(child: ReturnType<typeof spawn>): {
  getOutput: () => { stdout: string; stderr: string };
} {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return {
    getOutput: () => {
      return { stdout, stderr };
    },
  };
}

/** Marks a primary spawn error whose process/resource cleanup succeeded. */
function _markConfirmedCleanupPrimaryError(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    CONFIRMED_CLEANUP_PRIMARY_ERRORS.add(error);
  }
}

/**
 * Invokes `runner`, converting any synchronous throw into a rejected promise.
 */
function _invokeNativeRunner(
  runner: NativeProcessRunner,
  invocation: Readonly<NativeProcessInvocation>,
): Promise<NativeProcessResult> {
  try {
    return runner(invocation);
  } catch (error: unknown) {
    return Promise.reject(error);
  }
}

/** Confirms cleanup after child error/close and settles the run promise. */
function _finalizeNativeChildExit(
  options: Readonly<FinalizeNativeChildExitOptions>,
): void {
  void _confirmNativeCleanup(
    options.child,
    options.invocation,
    options.forceImmediateKill,
  ).then(
    () => {
      options.onConfirmed();
    },
    (cleanupError: unknown) => {
      options.reject(_toNativeCleanupError(cleanupError, options.primaryError));
    },
  );
}

/** Wires `error` and `close` cleanup confirmation handlers onto `child`. */
function _attachNativeChildSettlement(
  options: Readonly<NativeChildSettlementOptions>,
): void {
  let settled = false;
  const settleOnce = (
    forceImmediateKill: boolean,
    onConfirmed: () => void,
    primaryError?: Error,
  ): void => {
    if (settled) {
      return;
    }
    settled = true;
    options.cleanupTimers();
    _finalizeNativeChildExit({
      child: options.child,
      invocation: options.invocation,
      forceImmediateKill,
      primaryError,
      reject: options.reject,
      onConfirmed,
    });
  };
  options.child.once("error", (error) => {
    settleOnce(
      true,
      () => {
        _markConfirmedCleanupPrimaryError(error);
        options.reject(error);
      },
      error,
    );
  });
  options.child.once("close", (code) => {
    settleOnce(false, () => {
      options.resolvePromise({
        exitCode: code,
        ...options.capture.getOutput(),
      });
    });
  });
}

/** Confirms recorded resources after a synchronous no-child `spawn` error. */
function _finalizeNoChildSpawnError(
  invocation: Readonly<NativeProcessInvocation>,
  spawnError: unknown,
  reject: (reason: unknown) => void,
): void {
  const primaryError = spawnError instanceof Error ? spawnError : undefined;
  void _verifyRecordedGradingResources(invocation)
    .then((resources) => {
      _assertRecordedGradingResourcesRemoved(resources);
    })
    .then(
      () => {
        _markConfirmedCleanupPrimaryError(spawnError);
        reject(spawnError);
      },
      (cleanupError: unknown) => {
        reject(_toNativeCleanupError(cleanupError, primaryError));
      },
    );
}

/**
 * Default native process runner spawning `uvx` directly without a shell and
 * confirming process-group and grading-resource cleanup before settling.
 * Used by `inner`, `smevalsRecovery`, and resilience tests.
 *
 * @param invocation Command, argv, cwd, env, and optional abort/cleanup timing.
 * @returns Captured exit code, stdout, and stderr once cleanup is confirmed.
 */
export function spawnNativeProcess(
  invocation: Readonly<NativeProcessInvocation>,
): Promise<NativeProcessResult> {
  if (invocation.signal?.aborted === true) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "" });
  }
  return new Promise((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.argv, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (spawnError: unknown) {
      _finalizeNoChildSpawnError(invocation, spawnError, reject);
      return;
    }
    _attachNativeChildSettlement({
      child,
      invocation,
      capture: _captureNativeOutput(child),
      cleanupTimers: _bindNativeChildTimers(child, invocation.signal),
      resolvePromise,
      reject,
    });
  });
}

/**
 * Runs one native process with teardown registration before side effects so
 * campaign teardown awaits settled cleanup confirmation. Used by `inner` and
 * `smevalsRecovery`.
 *
 * @param options Native runner, invocation, abort label, and teardown callback.
 * @returns Settled native process result.
 */
export async function runTrackedNativeProcess(options: {
  runner: NativeProcessRunner;
  invocation: Readonly<NativeProcessInvocation>;
  abortLabel: string;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
  ) => void | Promise<void>;
}): Promise<NativeProcessResult> {
  let cleanupError: unknown;
  let hasCleanupError = false;
  let processSettled: Promise<void> = Promise.resolve();
  await options.onTeardownRegistered?.(async () => {
    await processSettled;
    if (hasCleanupError) {
      throw cleanupError;
    }
  });
  if (options.invocation.signal?.aborted === true) {
    throw new Error(`${options.abortLabel} aborted before launch.`);
  }
  const runPromise = _invokeNativeRunner(options.runner, options.invocation);
  processSettled = runPromise.then(
    () => {},
    (error: unknown) => {
      if (
        typeof error !== "object" ||
        error === null ||
        !CONFIRMED_CLEANUP_PRIMARY_ERRORS.has(error)
      ) {
        cleanupError = error;
        hasCleanupError = true;
      }
    },
  );
  return runPromise;
}
