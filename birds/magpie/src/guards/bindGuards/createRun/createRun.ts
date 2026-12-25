import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CheckpointObservation } from "../../checkpoint/checkpoint.types.ts";
import { createCompletionState } from "../../evidence/completion/completionHelpers.ts";
import { createObservations } from "../../repetition/createObservations/createObservations.ts";
import { createRepetition } from "../../repetition/createRepetition.ts";
import { createShell } from "../../shell/createShell.ts";
import {
  WALL_BUDGET_MS,
  type CreateRunOptions,
  type Run,
  type RunEvidenceState,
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

/** Creates initial per-run evidence state held beside guard state on `Run`. */
function _createRunEvidenceState(): RunEvidenceState {
  return {
    completion: createCompletionState(),
    abortController: new AbortController(),
    baselinePromise: undefined,
    evidenceRun: undefined,
    ledger: undefined,
    ledgerClosePromise: undefined,
    ledgerEndAttempted: false,
    persistedEndVerdict: undefined,
    selection: undefined,
    launchCwd: undefined,
    startupFailure: undefined,
    baselineFailure: undefined,
    cwdDriftFailure: undefined,
    lastRecordedCompletionAttempt: 0,
  };
}

/** Closes the run's open ledger at most once, ignoring close errors. */
function _closeRunLedgerOnce(evidence: RunEvidenceState): Promise<void> {
  if (evidence.ledgerClosePromise !== undefined) {
    return evidence.ledgerClosePromise;
  }
  const ledger = evidence.ledger;
  if (ledger === undefined) {
    return Promise.resolve();
  }
  try {
    evidence.ledgerClosePromise = Promise.resolve(ledger.close()).catch(() => {
      return undefined;
    });
  } catch {
    evidence.ledgerClosePromise = Promise.resolve();
  }
  return evidence.ledgerClosePromise;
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
  | "getStartedAt"
  | "remainingMs"
  | "getTurns"
  | "getUnchangedTurns"
  | "getStopReason"
  | "isSettled"
  | "isDisposed"
> {
  return {
    getStartedAt: () => {
      return state.startedAt;
    },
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

/** Builds settling guard, evidence abort, and ledger-close methods. */
function _createRunEvidenceMethods(
  options: Readonly<{
    state: RunMutableState;
    evidence: RunEvidenceState;
    settlingState: { active: boolean };
  }>,
): Pick<
  Run,
  | "beginSettling"
  | "isSettling"
  | "getEvidenceSignal"
  | "abortEvidence"
  | "closeLedgerOnce"
> {
  const { state, evidence, settlingState } = options;
  return {
    beginSettling: () => {
      if (settlingState.active || state.settled || state.disposed) {
        return false;
      }
      settlingState.active = true;
      return true;
    },
    isSettling: () => {
      return settlingState.active && !state.settled && !state.disposed;
    },
    getEvidenceSignal: () => {
      return evidence.abortController.signal;
    },
    abortEvidence: () => {
      if (!evidence.abortController.signal.aborted) {
        evidence.abortController.abort();
      }
    },
    closeLedgerOnce: () => {
      return _closeRunLedgerOnce(evidence);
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
  options: Readonly<{
    state: RunMutableState;
    evidence: RunEvidenceState;
    settlingState: { active: boolean };
  }>,
): Pick<Run, "armTimer" | "clearTimer" | "stop" | "dispose"> {
  const { state, evidence, settlingState } = options;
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
      evidence.ledger?.invalidatePublication();
      if (!evidence.abortController.signal.aborted) {
        evidence.abortController.abort();
      }
      abortContextSafely(state.currentCtx);
    },
    dispose: () => {
      settlingState.active = false;
      state.disposed = true;
      state.settled = true;
      clearRunTimer(state);
      if (!evidence.abortController.signal.aborted) {
        evidence.abortController.abort();
      }
      void _closeRunLedgerOnce(evidence);
      evidence.baselinePromise = undefined;
      evidence.evidenceRun = undefined;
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
  const evidence = _createRunEvidenceState();
  const settlingState = { active: false };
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
    evidence,
    ..._createRunContextMethods(state),
    ..._createRunStatusMethods(state),
    ..._createRunEvidenceMethods({ state, evidence, settlingState }),
    ..._createRunProgressMethods({ state, repetition }),
    ..._createRunBlockCounterMethods(state),
    ..._createRunResourceMethods(state),
    ..._createRunTimerAndStopMethods({ state, evidence, settlingState }),
    ..._createRunSettlementMethods({ state, shell }),
  };
}
