import type { ShellGuard } from "../../shell/shell.types.ts";
import type {
  CheckpointCaptureResult,
  EnsureCheckpointOptions,
  EnsureWorkspaceOptions,
  HandBackDelta,
  RunSnapshot,
  WorkspaceResolutionResult,
} from "../bindGuards.types.ts";
import {
  computeElapsedMs,
  readContextCwd,
  type RunMutableState,
} from "./runTimerHelpers.ts";

/** Lazily verifies and memoizes the canonical `Workspace` for a run. */
export function ensureRunWorkspace(
  options: Readonly<{
    state: RunMutableState;
    ensure: EnsureWorkspaceOptions;
  }>,
): Promise<WorkspaceResolutionResult> {
  const { state, ensure } = options;
  if (state.workspacePromise !== undefined) {
    return state.workspacePromise;
  }
  const cwd = readContextCwd(state.currentCtx);
  state.workspacePromise = ensure
    .createWorkspaceFn({ cwd, packageDir: ensure.packageDir })
    .then(
      (workspace): WorkspaceResolutionResult => {
        state.resolvedWorkspace = workspace;
        return { ok: true, workspace };
      },
      (): WorkspaceResolutionResult => {
        return {
          ok: false,
          reason: "Blocked: failed to verify workspace boundaries.",
        };
      },
    );
  return state.workspacePromise;
}

/** Lazily captures and memoizes one shared `Checkpoint` for a run. */
export function ensureRunCheckpoint(
  options: Readonly<{
    state: RunMutableState;
    ensure: EnsureCheckpointOptions;
  }>,
): Promise<CheckpointCaptureResult> {
  const { state, ensure } = options;
  if (state.checkpointPromise !== undefined) {
    return state.checkpointPromise;
  }
  state.checkpointPromise = ensure.captureFn(ensure.workspace).then(
    (checkpoint): CheckpointCaptureResult => {
      state.capturedCheckpoint = checkpoint;
      state.checkpointStatus = "captured";
      return { ok: true, checkpoint };
    },
    (): CheckpointCaptureResult => {
      state.capturedCheckpoint = undefined;
      state.checkpointStatus = "failed";
      return {
        ok: false,
        reason: "Blocked: failed to capture workspace checkpoint.",
      };
    },
  );
  return state.checkpointPromise;
}

/** Tracks an in-flight async guard operation until it settles. */
export function trackInFlightWork<TResult>(
  options: Readonly<{ state: RunMutableState; work: Promise<TResult> }>,
): Promise<TResult> {
  const { state, work } = options;
  const settledTracker = work.then(
    () => {
      return undefined;
    },
    () => {
      return undefined;
    },
  );
  state.inFlightWork.add(settledTracker);
  void settledTracker.finally(() => {
    state.inFlightWork.delete(settledTracker);
  });
  return work;
}

/** Drains all currently tracked in-flight work before settlement freezes. */
export async function waitForInFlightWork(
  state: RunMutableState,
): Promise<void> {
  if (state.inFlightWork.size === 0) {
    return;
  }
  const batch = Array.from(state.inFlightWork);
  await Promise.allSettled(batch);
  if (state.inFlightWork.size > 0) {
    await waitForInFlightWork(state);
  }
}

/** Builds a point-in-time `RunSnapshot` from mutable or frozen state. */
export function buildRunSnapshot(
  options: Readonly<{ state: RunMutableState; shell: ShellGuard }>,
): RunSnapshot {
  const { state, shell } = options;
  if (state.frozenSnapshot !== undefined) {
    return {
      ...state.frozenSnapshot,
      lastShellFailure:
        state.frozenSnapshot.lastShellFailure === undefined
          ? undefined
          : { ...state.frozenSnapshot.lastShellFailure },
    };
  }
  return {
    stopReason: state.stopReason,
    elapsedMs: computeElapsedMs(state),
    turns: state.turns,
    unchangedTurns: state.unchangedTurns,
    unknownScanTurns: state.unknownScanTurns,
    repetitionBlocks: state.repetitionBlocks,
    safetyBlocks: state.safetyBlocks,
    checkpointBlocks: state.checkpointBlocks,
    checkpointStatus: state.checkpointStatus,
    checkpointDirectory: state.capturedCheckpoint?.directory,
    lastShellFailure: shell.lastFailure(),
  };
}

/** Measures the final baseline delta against the original checkpoint. */
export async function measureFinalDelta(
  state: Readonly<RunMutableState>,
): Promise<HandBackDelta> {
  if (state.capturedCheckpoint !== undefined) {
    return state.capturedCheckpoint.delta().catch(() => {
      return "unknown";
    });
  }
  return state.checkpointStatus === "failed" ? "unknown" : "absent";
}
