import { EXECUTION_SCHEMA } from "../evidence/schemas.ts";
import type {
  Execution,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import type {
  MeterState,
  ProcessExitInfo,
  TokenAccountingSummary,
} from "./meterTypes.ts";
import { reconcileTokenAccounting } from "./reconcile.ts";
import { feedRequestBytes } from "./sseUsage.ts";

/** Returns terminal reasons driven directly by process exit or timeouts. */
function _getProcessExitTerminalReason(
  exit: Readonly<ProcessExitInfo> | undefined,
): Execution["terminalReason"] | undefined {
  if (exit?.launchError === true) {
    return "launch_error";
  }
  if (exit?.transportError === true) {
    return "transport_error";
  }
  if (exit?.supervisorTimeout === true) {
    return "supervisor_timeout";
  }
  if (exit?.nativeTimeout === true) {
    return "native_timeout";
  }
  return undefined;
}

/** Determines the typed `Execution.terminalReason` from exit/event facts. */
function _getTerminalReason(
  state: MeterState,
  tokens: Readonly<TokenAccountingSummary>,
): Execution["terminalReason"] {
  const exit = state.processExit;
  if (tokens.anyDrainFailed) {
    return "drain_timeout";
  }
  const direct = _getProcessExitTerminalReason(exit);
  if (direct !== undefined) {
    return direct;
  }
  if (tokens.anyTransportError) {
    return "transport_error";
  }
  if (state.sawGuardAbort) {
    return "guard_abort";
  }
  if (exit?.signal !== null && exit?.signal !== undefined) {
    return "signal";
  }
  if (
    exit?.exitCode !== null &&
    exit?.exitCode !== undefined &&
    exit.exitCode !== 0
  ) {
    return "nonzero_exit";
  }
  const normalStop =
    exit?.exitCode === 0 &&
    !state.sawAgentSettledAborted &&
    state.lastStopReason === "stop" &&
    state.sawTerminalAgentEvent;
  return normalStop ? "normal_stop" : "unknown";
}

/** Returns true iff tracked tool-call sets violate turn-scoped invariants. */
function _hasInconsistentToolCounts(state: Readonly<MeterState>): boolean {
  const sets = [
    state.startedCallKeys,
    state.endedCallKeys,
    state.blockedCallKeys,
    state.failedCallKeys,
    state.editCallKeys,
  ];
  const hasUnknownKey = sets.some((set) => {
    return [...set].some((key) => {
      return !state.requestedCallKeys.has(key);
    });
  });
  return (
    hasUnknownKey ||
    state.startedCallKeys.size + state.blockedCallKeys.size >
      state.requestedCallKeys.size ||
    state.failedCallKeys.size > state.requestedCallKeys.size ||
    state.editCallKeys.size > state.startedCallKeys.size
  );
}

/** Returns true iff any accounting invariant failed on `state`/`tokens`. */
function _hasAccountingGap(
  state: Readonly<MeterState>,
  tokens: Readonly<TokenAccountingSummary>,
  terminalReason: Execution["terminalReason"],
  timedOut: boolean,
): boolean {
  const missingAgentEvents =
    state.agentEndAssistantCount !== undefined &&
    state.agentEndAssistantCount > state.assistantTurns;
  const unfinishedCompaction =
    !timedOut && state.compactionStarts > state.compactionEnds;
  return (
    tokens.hasConflict ||
    tokens.missingUsage ||
    tokens.anyMalformedFrame ||
    state.initialError ||
    !state.sawPiEvents ||
    state.streamCorrupted ||
    state.droppedEvents ||
    state.toolAccountingInconsistent ||
    _hasInconsistentToolCounts(state) ||
    missingAgentEvents ||
    unfinishedCompaction ||
    terminalReason === "unknown"
  );
}

/** Collects failure reason codes and computes strict evidence completeness. */
function _evaluateCompleteness(
  state: MeterState,
  tokens: Readonly<TokenAccountingSummary>,
  terminalReason: Execution["terminalReason"],
): { reasons: ReasonCode[]; coverage: Execution["coverage"] } {
  const reasons = new Set<ReasonCode>();
  const exit = state.processExit;
  const timedOut =
    exit?.supervisorTimeout === true || exit?.nativeTimeout === true;
  if (exit?.stopConfirmed === false || exit === undefined) {
    reasons.add("stop_unconfirmed");
  }
  if (tokens.anyDrainFailed) {
    reasons.add("drain_failed");
    reasons.add("accounting_incomplete");
  }
  if (tokens.anyTransportError) {
    reasons.add("transport_failed");
    reasons.add("accounting_incomplete");
  }
  if (_hasAccountingGap(state, tokens, terminalReason, timedOut)) {
    reasons.add("accounting_incomplete");
  }
  const list = [...reasons];
  if (list.length === 0) {
    return { reasons: list, coverage: "complete" };
  }
  const hasAnySignal = state.requests.length > 0 || state.sawPiEvents;
  return { reasons: list, coverage: hasAnySignal ? "partial" : "missing" };
}

/** Returns `Execution.counterSource` from observed relay and pi signals. */
function _getCounterSource(state: MeterState): Execution["counterSource"] {
  const hasRelay = state.requests.length > 0;
  const hasPi = state.piAssistantUsages.length > 0;
  if (hasRelay && hasPi) {
    return "relay_and_pi";
  }
  if (hasRelay) {
    return "relay_only";
  }
  if (hasPi) {
    return "pi_only";
  }
  return "none";
}

/** Wraps an observed integer count or returns a tagged unknown count. */
function _piCount(
  state: MeterState,
  value: number,
  tokens: Readonly<TokenAccountingSummary>,
): ObservedCount {
  if (!state.sawPiEvents) {
    return { status: "unknown", reason: "unobserved" };
  }
  if (
    state.streamCorrupted ||
    state.droppedEvents ||
    state.toolAccountingInconsistent ||
    _hasInconsistentToolCounts(state) ||
    (tokens.anyTransportError && !state.sawTerminalAgentEvent)
  ) {
    return { status: "unknown", reason: "stream_dropped" };
  }
  return { status: "observed", value };
}

/** Builds the validated `Execution` payload from finalized meter totals. */
function _buildExecutionRecord(options: {
  state: MeterState;
  tokens: Readonly<TokenAccountingSummary>;
  terminalReason: Execution["terminalReason"];
  coverage: Execution["coverage"];
}): Execution {
  const { state, tokens, terminalReason, coverage } = options;
  const exit = state.processExit;
  const interruptedCount = state.requests.filter((request) => {
    return request.interrupted;
  }).length;
  const drainedCount = state.requests.filter((request) => {
    return request.drained;
  }).length;
  return EXECUTION_SCHEMA.parse({
    exitCode: exit?.exitCode ?? null,
    signal: exit?.signal ?? null,
    supervisorTimeout: exit?.supervisorTimeout ?? false,
    nativeTimeout: exit?.nativeTimeout ?? false,
    terminalReason,
    turns: _piCount(state, state.assistantTurns, tokens),
    requestedCalls: _piCount(state, state.requestedCallKeys.size, tokens),
    callStarts: _piCount(state, state.startedCallKeys.size, tokens),
    callFailures: _piCount(state, state.failedCallKeys.size, tokens),
    errors: _piCount(state, state.errors, tokens),
    guardEvents: _piCount(state, state.guardCallKeys.size, tokens),
    editEvents: _piCount(state, state.editCallKeys.size, tokens),
    compactionEvents: _piCount(state, state.compactionEnds, tokens),
    requests: { status: "observed", value: state.requests.length },
    firstPromptTokens: tokens.firstPromptTokens,
    inputTokens: tokens.inputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
    outputTokens: tokens.outputTokens,
    interruptedRequests: { status: "observed", value: interruptedCount },
    drainedRequests: { status: "observed", value: drainedCount },
    deliveredBytes: { status: "observed", value: state.deliveredBytes },
    counterSource: _getCounterSource(state),
    coverage,
  });
}

/** Finalizes open requests, reconciles counters, and returns `Execution`. */
export function finalizeExecution(state: MeterState): Execution {
  if (state.activeRequest !== undefined && !state.activeRequest.closed) {
    feedRequestBytes(state.activeRequest, new Uint8Array(0), true);
    state.activeRequest.closed = true;
  }
  const tokens = reconcileTokenAccounting(state);
  const terminalReason = _getTerminalReason(state, tokens);
  const { reasons, coverage } = _evaluateCompleteness(
    state,
    tokens,
    terminalReason,
  );
  state.lastFailureReasons = reasons;
  return _buildExecutionRecord({ state, tokens, terminalReason, coverage });
}
