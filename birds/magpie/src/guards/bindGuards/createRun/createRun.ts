import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CheckpointObservation } from "../../checkpoint/checkpoint.types.ts";
import { createObservations } from "../../repetition/createObservations/createObservations.ts";
import { createRepetition } from "../../repetition/createRepetition.ts";
import { createShell } from "../../shell/createShell.ts";
import {
  WALL_BUDGET_MS,
  type CreateRunOptions,
  type Run,
} from "../bindGuards.types.ts";
import {
  buildRunSnapshot,
  ensureRunCheckpoint,
  ensureRunWorkspace,
  measureFinalDelta,
  trackInFlightWork,
  waitForInFlightWork,
} from "./runResourceHelpers.ts";
import {
  abortContextSafely,
  armRunTimer,
  clearRunTimer,
  computeElapsedMs,
  createRunState,
  readContextCwd,
  readContextMode,
  type RunMutableState,
} from "./runTimerHelpers.ts";

const _NOOP_APPEND_ENTRY: Pick<ExtensionAPI, "appendEntry"> = {
  appendEntry: () => {},
};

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
      const mode = readContextMode(ctx);
      if (mode !== undefined) {
        state.lastMode = mode;
      }
    },
    getMode: () => {
      return readContextMode(state.currentCtx) ?? state.lastMode;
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
      return Math.max(0, WALL_BUDGET_MS - computeElapsedMs(state));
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
  options: Readonly<{
    state: RunMutableState;
    repetition: ReturnType<typeof createRepetition>;
    outcome: CheckpointObservation | "pre-capture";
  }>,
): void {
  const { state, repetition, outcome } = options;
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
  options: Readonly<{
    state: RunMutableState;
    repetition: ReturnType<typeof createRepetition>;
  }>,
): Pick<
  Run,
  | "recordTurnStart"
  | "recordToolTurnProgress"
  | "markAssistantMessageMatched"
  | "resetAssistantMessageMatch"
  | "wasCurrentAssistantMessageMatched"
> {
  const { state, repetition } = options;
  return {
    recordTurnStart: () => {
      if (!state.settled && !state.disposed) {
        state.turns += 1;
      }
    },
    recordToolTurnProgress: (outcome) => {
      _recordToolTurnProgress({ state, repetition, outcome });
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
    ensureWorkspace: (ensure) => {
      return ensureRunWorkspace({ state, ensure });
    },
    getWorkspace: () => {
      return state.resolvedWorkspace;
    },
    ensureCheckpoint: (ensure) => {
      return ensureRunCheckpoint({ state, ensure });
    },
    getCheckpoint: () => {
      return state.capturedCheckpoint;
    },
    trackInFlight: (work) => {
      return trackInFlightWork({ state, work });
    },
    waitForInFlight: () => {
      return waitForInFlightWork(state);
    },
  };
}

/** Builds timer and idempotent stop methods for a `Run`. */
function _createRunTimerAndStopMethods(
  state: RunMutableState,
): Pick<Run, "armTimer" | "clearTimer" | "stop" | "dispose"> {
  return {
    armTimer: (timer) => {
      armRunTimer({ state, timer });
    },
    clearTimer: () => {
      clearRunTimer(state);
    },
    stop: (reason) => {
      if (state.stopReason !== undefined || state.settled || state.disposed) {
        return;
      }
      state.stopReason = reason;
      clearRunTimer(state);
      abortContextSafely(state.currentCtx);
    },
    dispose: () => {
      state.disposed = true;
      state.settled = true;
      clearRunTimer(state);
      state.currentCtx = undefined;
    },
  };
}

/** Builds settlement freeze and baseline delta methods. */
function _createRunSettlementMethods(
  options: Readonly<{
    state: RunMutableState;
    shell: ReturnType<typeof createShell>;
  }>,
): Pick<Run, "freeze" | "measureFinalDelta"> {
  const { state, shell } = options;
  return {
    freeze: () => {
      clearRunTimer(state);
      state.settled = true;
      if (state.frozenSnapshot === undefined) {
        state.frozenSnapshot = buildRunSnapshot({ state, shell });
      }
      return buildRunSnapshot({ state, shell });
    },
    measureFinalDelta: () => {
      return measureFinalDelta(state);
    },
  };
}

/**
 * Creates one run-scoped guard state object owning repetition, shell, and
 * observation trackers, monotonic wall-time tracking, turn and block counters,
 * and an idempotent terminal `stop(reason)` handler.
 *
 * Called by `bindGuards` when a new Magpie run starts.
 */
export function createRun(options: Readonly<CreateRunOptions>): Run {
  const { ctx, pi = _NOOP_APPEND_ENTRY, createShellFn = createShell } = options;
  const state = createRunState(options);
  const repetition = createRepetition();
  const shell = createShellFn();
  const observations = createObservations({
    pi,
    cwd: readContextCwd(ctx),
  });

  return {
    repetition,
    shell,
    observations,
    ..._createRunContextMethods(state),
    ..._createRunStatusMethods(state),
    ..._createRunProgressMethods({ state, repetition }),
    ..._createRunBlockCounterMethods(state),
    ..._createRunResourceMethods(state),
    ..._createRunTimerAndStopMethods(state),
    ..._createRunSettlementMethods({ state, shell }),
  };
}
