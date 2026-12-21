import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  Checkpoint,
  CheckpointObservation,
} from "../checkpoint/checkpoint.types.ts";
import { createObservations } from "../repetition/observations.ts";
import { createRepetition } from "../repetition/repetition.ts";
import type { Workspace } from "../safety/safety.types.ts";
import { createShell } from "../shell/shell.ts";
import {
  WALL_BUDGET_MS,
  type ArmRunTimerOptions,
  type CheckpointCaptureResult,
  type CheckpointStatus,
  type CreateRunOptions,
  type EnsureCheckpointOptions,
  type EnsureWorkspaceOptions,
  type GuardClock,
  type HandBackDelta,
  type Run,
  type RunSnapshot,
  type StopReason,
  type WorkspaceResolutionResult,
} from "./bindGuards.types.ts";

export {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
} from "./bindGuards.types.ts";
export type {
  CheckpointStatus,
  CreateRunOptions,
  GuardClock,
  HandBackDelta,
  Run,
  RunSnapshot,
  StopReason,
} from "./bindGuards.types.ts";

type RunMutableState = {
  readonly startedAtMs: number;
  readonly now: () => number;
  currentCtx: ExtensionContext | undefined;
  lastMode: ExtensionContext["mode"] | undefined;
  turns: number;
  unchangedTurns: number;
  unknownScanTurns: number;
  repetitionBlocks: number;
  safetyBlocks: number;
  checkpointBlocks: number;
  stopReason: StopReason | undefined;
  settled: boolean;
  disposed: boolean;
  assistantMessageMatched: boolean;
  workspacePromise: Promise<WorkspaceResolutionResult> | undefined;
  resolvedWorkspace: Workspace | undefined;
  checkpointPromise: Promise<CheckpointCaptureResult> | undefined;
  capturedCheckpoint: Checkpoint | undefined;
  checkpointStatus: CheckpointStatus;
  frozenSnapshot: RunSnapshot | undefined;
  timerClock: Readonly<GuardClock> | undefined;
  timerHandle: unknown;
  readonly inFlightWork: Set<Promise<void>>;
};

const _NOOP_APPEND_ENTRY: Pick<ExtensionAPI, "appendEntry"> = {
  appendEntry: () => {},
};

/** Reads the default monotonic millisecond clock via `performance.now()`. */
function _readMonotonicNow(): number {
  return performance.now();
}

/** Safely reads `ctx.mode` without throwing on invalidated contexts. */
function _readContextMode(
  ctx: ExtensionContext | undefined,
): ExtensionContext["mode"] | undefined {
  if (ctx === undefined) {
    return undefined;
  }
  try {
    return ctx.mode;
  } catch {
    return undefined;
  }
}

/** Safely reads `ctx.cwd` without throwing on invalidated contexts. */
function _readContextCwd(ctx: ExtensionContext | undefined): string {
  if (ctx === undefined) {
    return "";
  }
  try {
    return typeof ctx.cwd === "string" ? ctx.cwd : "";
  } catch {
    return "";
  }
}

/** Safely calls `ctx.abort()`, ignoring errors on stale or idle contexts. */
function _abortContextSafely(ctx: ExtensionContext | undefined): void {
  if (ctx === undefined) {
    return;
  }
  try {
    ctx.abort();
  } catch {
    // Ignore abort failures on already-invalidated or idle contexts.
  }
}

/** Computes non-negative monotonic elapsed milliseconds for `state`. */
function _computeElapsedMs(state: Readonly<RunMutableState>): number {
  if (state.frozenSnapshot !== undefined) {
    return state.frozenSnapshot.elapsedMs;
  }
  const currentNow = state.now();
  if (!Number.isFinite(currentNow) || !Number.isFinite(state.startedAtMs)) {
    return WALL_BUDGET_MS;
  }
  return Math.max(0, currentNow - state.startedAtMs);
}

/** Clears any armed wall-time timer stored on `state`. */
function _clearRunTimer(state: RunMutableState): void {
  if (state.timerHandle === undefined || state.timerClock === undefined) {
    state.timerHandle = undefined;
    return;
  }
  const activeHandle = state.timerHandle;
  const activeClock = state.timerClock;
  state.timerHandle = undefined;
  try {
    activeClock.clearTimeout(activeHandle);
  } catch {
    // Ignore timer cancellation errors during teardown.
  }
}

/** Arms one wall-time timer that re-arms if libuv wakes slightly early. */
function _armRunTimer(
  state: RunMutableState,
  options: Readonly<ArmRunTimerOptions>,
): void {
  if (
    state.disposed ||
    state.settled ||
    state.stopReason !== undefined ||
    state.timerHandle !== undefined
  ) {
    return;
  }
  const scheduleCheck = (): void => {
    if (state.disposed || state.settled || state.stopReason !== undefined) {
      return;
    }
    const remaining = Math.max(0, WALL_BUDGET_MS - _computeElapsedMs(state));
    const delayMs = remaining <= 0 ? 0 : Math.ceil(remaining);
    state.timerClock = options.clock;
    state.timerHandle = options.clock.setTimeout(() => {
      state.timerHandle = undefined;
      if (state.disposed || state.settled || state.stopReason !== undefined) {
        return;
      }
      const liveRemaining = Math.max(
        0,
        WALL_BUDGET_MS - _computeElapsedMs(state),
      );
      if (liveRemaining > 0) {
        scheduleCheck();
        return;
      }
      options.onExpired();
    }, delayMs);
  };
  scheduleCheck();
}

/** Lazily resolves and memoizes the canonical `Workspace` for a run. */
function _ensureRunWorkspace(
  state: RunMutableState,
  options: Readonly<EnsureWorkspaceOptions>,
): Promise<WorkspaceResolutionResult> {
  if (state.workspacePromise !== undefined) {
    return state.workspacePromise;
  }
  const cwd = _readContextCwd(state.currentCtx);
  state.workspacePromise = options
    .createWorkspaceFn({ cwd, packageDir: options.packageDir })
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
function _ensureRunCheckpoint(
  state: RunMutableState,
  options: Readonly<EnsureCheckpointOptions>,
): Promise<CheckpointCaptureResult> {
  if (state.checkpointPromise !== undefined) {
    return state.checkpointPromise;
  }
  state.checkpointPromise = options.captureFn(options.workspace).then(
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
function _trackInFlightWork<TResult>(
  state: RunMutableState,
  work: Promise<TResult>,
): Promise<TResult> {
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
async function _waitForInFlightWork(state: RunMutableState): Promise<void> {
  if (state.inFlightWork.size === 0) {
    return;
  }
  const batch = Array.from(state.inFlightWork);
  await Promise.allSettled(batch);
  if (state.inFlightWork.size > 0) {
    await _waitForInFlightWork(state);
  }
}

/** Builds a point-in-time `RunSnapshot` from mutable or frozen state. */
function _buildSnapshot(
  state: Readonly<RunMutableState>,
  shell: Readonly<ReturnType<typeof createShell>>,
): RunSnapshot {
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
    elapsedMs: _computeElapsedMs(state),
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
async function _measureFinalDelta(
  state: Readonly<RunMutableState>,
): Promise<HandBackDelta> {
  if (state.capturedCheckpoint !== undefined) {
    try {
      return await state.capturedCheckpoint.delta();
    } catch {
      return "unknown";
    }
  }
  return state.checkpointStatus === "failed" ? "unknown" : "absent";
}

/** Creates the initial mutable state record owned by one `Run`. */
function _createRunState(options: Readonly<CreateRunOptions>): RunMutableState {
  const now = options.now ?? _readMonotonicNow;
  return {
    startedAtMs: now(),
    now,
    currentCtx: options.ctx,
    lastMode: _readContextMode(options.ctx),
    turns: 0,
    unchangedTurns: 0,
    unknownScanTurns: 0,
    repetitionBlocks: 0,
    safetyBlocks: 0,
    checkpointBlocks: 0,
    stopReason: undefined,
    settled: false,
    disposed: false,
    assistantMessageMatched: false,
    workspacePromise: undefined,
    resolvedWorkspace: undefined,
    checkpointPromise: undefined,
    capturedCheckpoint: undefined,
    checkpointStatus: "absent",
    frozenSnapshot: undefined,
    timerClock: undefined,
    timerHandle: undefined,
    inFlightWork: new Set(),
  };
}

/** Builds context read/write accessors for a `Run`. */
function _createRunContextMethods(
  state: RunMutableState,
): Pick<Run, "getContext" | "setContext" | "getMode"> {
  return {
    getContext: () => {
      return state.currentCtx;
    },
    setContext: (ctx) => {
      if (state.disposed) {
        return;
      }
      state.currentCtx = ctx;
      const mode = _readContextMode(ctx);
      if (mode !== undefined) {
        state.lastMode = mode;
      }
    },
    getMode: () => {
      return _readContextMode(state.currentCtx) ?? state.lastMode;
    },
  };
}

/** Builds timing, turn, and status query methods for a `Run`. */
function _createRunStatusMethods(
  state: RunMutableState,
): Pick<
  Run,
  | "remainingMs"
  | "getTurns"
  | "getUnchangedTurns"
  | "getStopReason"
  | "isSettled"
  | "isDisposed"
> {
  return {
    remainingMs: () => {
      return Math.max(0, WALL_BUDGET_MS - _computeElapsedMs(state));
    },
    getTurns: () => {
      return state.turns;
    },
    getUnchangedTurns: () => {
      return state.unchangedTurns;
    },
    getStopReason: () => {
      return state.stopReason;
    },
    isSettled: () => {
      return state.settled;
    },
    isDisposed: () => {
      return state.disposed;
    },
  };
}

/** Updates unchanged and unknown scan streaks from one tool-turn outcome. */
function _recordToolTurnProgress(
  state: RunMutableState,
  repetition: ReturnType<typeof createRepetition>,
  outcome: CheckpointObservation | "pre-capture",
): void {
  if (state.settled || state.disposed) {
    return;
  }
  if (outcome === "changed") {
    state.unchangedTurns = 0;
    state.unknownScanTurns = 0;
    repetition.progress();
    return;
  }
  state.unchangedTurns += 1;
  if (outcome === "unknown") {
    state.unknownScanTurns += 1;
  }
}

/** Builds turn and progress counter mutators for a `Run`. */
function _createRunProgressMethods(
  state: RunMutableState,
  repetition: ReturnType<typeof createRepetition>,
): Pick<
  Run,
  | "recordTurnStart"
  | "recordToolTurnProgress"
  | "markAssistantMessageMatched"
  | "resetAssistantMessageMatch"
  | "wasCurrentAssistantMessageMatched"
> {
  return {
    recordTurnStart: () => {
      if (!state.settled && !state.disposed) {
        state.turns += 1;
      }
    },
    recordToolTurnProgress: (outcome) => {
      _recordToolTurnProgress(state, repetition, outcome);
    },
    markAssistantMessageMatched: () => {
      state.assistantMessageMatched = true;
    },
    resetAssistantMessageMatch: () => {
      state.assistantMessageMatched = false;
    },
    wasCurrentAssistantMessageMatched: () => {
      return state.assistantMessageMatched;
    },
  };
}

/** Builds guard-block counter increment methods for a `Run`. */
function _createRunBlockCounterMethods(
  state: RunMutableState,
): Pick<
  Run,
  | "incrementRepetitionBlocks"
  | "incrementSafetyBlocks"
  | "incrementCheckpointBlocks"
> {
  return {
    incrementRepetitionBlocks: () => {
      if (!state.settled && !state.disposed) {
        state.repetitionBlocks += 1;
      }
    },
    incrementSafetyBlocks: () => {
      if (!state.settled && !state.disposed) {
        state.safetyBlocks += 1;
      }
    },
    incrementCheckpointBlocks: () => {
      if (!state.settled && !state.disposed) {
        state.checkpointBlocks += 1;
      }
    },
  };
}

/** Builds lazy workspace, checkpoint, and in-flight work methods. */
function _createRunResourceMethods(
  state: RunMutableState,
): Pick<
  Run,
  | "ensureWorkspace"
  | "getWorkspace"
  | "ensureCheckpoint"
  | "getCheckpoint"
  | "trackInFlight"
  | "waitForInFlight"
> {
  return {
    ensureWorkspace: (options) => {
      return _ensureRunWorkspace(state, options);
    },
    getWorkspace: () => {
      return state.resolvedWorkspace;
    },
    ensureCheckpoint: (options) => {
      return _ensureRunCheckpoint(state, options);
    },
    getCheckpoint: () => {
      return state.capturedCheckpoint;
    },
    trackInFlight: (work) => {
      return _trackInFlightWork(state, work);
    },
    waitForInFlight: () => {
      return _waitForInFlightWork(state);
    },
  };
}

/** Builds timer and idempotent stop methods for a `Run`. */
function _createRunTimerAndStopMethods(
  state: RunMutableState,
): Pick<Run, "armTimer" | "clearTimer" | "stop" | "dispose"> {
  return {
    armTimer: (options) => {
      _armRunTimer(state, options);
    },
    clearTimer: () => {
      _clearRunTimer(state);
    },
    stop: (reason) => {
      if (state.stopReason !== undefined || state.settled || state.disposed) {
        return;
      }
      state.stopReason = reason;
      _clearRunTimer(state);
      _abortContextSafely(state.currentCtx);
    },
    dispose: () => {
      state.disposed = true;
      state.settled = true;
      _clearRunTimer(state);
      state.currentCtx = undefined;
    },
  };
}

/** Builds settlement freeze and baseline delta methods. */
function _createRunSettlementMethods(
  state: RunMutableState,
  shell: ReturnType<typeof createShell>,
): Pick<Run, "freeze" | "measureFinalDelta"> {
  return {
    freeze: () => {
      _clearRunTimer(state);
      state.settled = true;
      if (state.frozenSnapshot === undefined) {
        state.frozenSnapshot = _buildSnapshot(state, shell);
      }
      return _buildSnapshot(state, shell);
    },
    measureFinalDelta: () => {
      return _measureFinalDelta(state);
    },
  };
}

/**
 * Creates one run-scoped guard state object owning Tasks 1 through 4 helpers,
 * monotonic wall-time tracking, turn and block counters, and an idempotent
 * terminal `stop(reason)` handler.
 */
export function createRun(options: Readonly<CreateRunOptions>): Run {
  const state = _createRunState(options);
  const repetition = createRepetition();
  const shell = (options.createShellFn ?? createShell)();
  const observations = createObservations({
    pi: options.pi ?? _NOOP_APPEND_ENTRY,
    cwd: _readContextCwd(options.ctx),
  });

  return {
    repetition,
    shell,
    observations,
    ..._createRunContextMethods(state),
    ..._createRunStatusMethods(state),
    ..._createRunProgressMethods(state, repetition),
    ..._createRunBlockCounterMethods(state),
    ..._createRunResourceMethods(state),
    ..._createRunTimerAndStopMethods(state),
    ..._createRunSettlementMethods(state, shell),
  };
}
