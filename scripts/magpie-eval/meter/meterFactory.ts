import type { Arm } from "../barePi/barePi.ts";
import type {
  RelayRequestByteEvent,
  RelayRequestEndEvent,
  RelayRequestStartEvent,
} from "../relay/relay.ts";
import { finalizeExecution } from "./executionSummary.ts";
import type { MeasureInitialOptions, Meter, MeterState } from "./meterTypes.ts";
import { consumePiEventLine } from "./piEvents.ts";
import { feedRequestBytes, startTrackedRequest } from "./sseUsage.ts";

/** Creates an initial empty mutable `MeterState` for `arm`. */
function _createInitialState(
  arm: Arm,
  options: Readonly<MeasureInitialOptions>,
): MeterState {
  return {
    arm,
    options,
    initialInput: undefined,
    initialError: false,
    deliveryCut: false,
    requests: [],
    activeRequest: undefined,
    deliveredBytes: 0,
    sawPiEvents: false,
    streamCorrupted: false,
    droppedEvents: false,
    turnOrdinal: 0,
    turnStarts: 0,
    compactionStarts: 0,
    compactionEnds: 0,
    compactionInProgress: false,
    seenAssistantKeys: new Set<string>(),
    assistantTurns: 0,
    lastStopReason: undefined,
    sawGuardAbort: false,
    sawTerminalAgentEvent: false,
    sawAgentSettledAborted: false,
    agentEndAssistantCount: undefined,
    piAssistantUsages: [],
    requestedCallKeys: new Set<string>(),
    startedCallKeys: new Set<string>(),
    endedCallKeys: new Set<string>(),
    blockedCallKeys: new Set<string>(),
    failedCallKeys: new Set<string>(),
    guardCallKeys: new Set<string>(),
    editCallKeys: new Set<string>(),
    toolAccountingInconsistent: false,
    errors: 0,
    lastBeginBodyRef: undefined,
    lastObserveChunkRef: undefined,
    lastObserveDelivered: false,
    processExit: undefined,
    lastFailureReasons: [],
  };
}

/** Handles `onRequestStart`, deduplicating if `begin` already started it. */
function _handleRelayStart(
  state: MeterState,
  event: Readonly<RelayRequestStartEvent>,
): void {
  if (
    state.lastBeginBodyRef !== undefined &&
    event.body === state.lastBeginBodyRef &&
    state.activeRequest !== undefined
  ) {
    state.lastBeginBodyRef = undefined;
    state.activeRequest.ordinal = event.requestOrdinal;
    return;
  }
  state.lastBeginBodyRef = undefined;
  startTrackedRequest(state, event.body, event.requestOrdinal);
}

/** Handles `onRequestBytes`, deduplicating if `observe` already fed it. */
function _handleRelayBytes(
  state: MeterState,
  event: Readonly<RelayRequestByteEvent>,
): void {
  const effectiveDelivered = event.delivered && !state.deliveryCut;
  if (
    state.lastObserveChunkRef !== undefined &&
    event.chunk === state.lastObserveChunkRef
  ) {
    state.lastObserveChunkRef = undefined;
    if (state.lastObserveDelivered && !effectiveDelivered) {
      state.deliveredBytes = Math.max(
        0,
        state.deliveredBytes - event.chunk.byteLength,
      );
    } else if (!state.lastObserveDelivered && effectiveDelivered) {
      state.deliveredBytes += event.chunk.byteLength;
    }
    return;
  }
  state.lastObserveChunkRef = undefined;
  const target = state.requests.find((request) => {
    return request.ordinal === event.requestOrdinal;
  });
  if (target === undefined) {
    return;
  }
  if (effectiveDelivered) {
    state.deliveredBytes += event.chunk.byteLength;
  }
  feedRequestBytes(target, event.chunk, false);
}

/** Handles a typed relay request-end notification on the matching tracker. */
function _handleRelayEnd(
  state: MeterState,
  event: Readonly<RelayRequestEndEvent>,
): void {
  const target = state.requests.find((request) => {
    return request.ordinal === event.requestOrdinal;
  });
  if (target === undefined) {
    return;
  }
  feedRequestBytes(target, new Uint8Array(0), true);
  target.statusCode = event.statusCode;
  target.interrupted = event.interrupted;
  target.drained = event.drained;
  target.drainFailed = event.drainFailed;
  target.error = event.error || event.statusCode >= 400;
  target.closed = true;
}

/** Feeds one raw chunk from `observe(chunk)` into the active request. */
function _observeRawChunk(state: MeterState, chunk: Uint8Array): void {
  const active = state.activeRequest;
  if (active === undefined) {
    return;
  }
  state.lastObserveChunkRef = chunk;
  state.lastObserveDelivered = !state.deliveryCut;
  if (!state.deliveryCut) {
    state.deliveredBytes += chunk.byteLength;
  }
  feedRequestBytes(active, chunk, false);
}

/** Builds the relay-facing callback methods for a `Meter` instance. */
function _createMeterRelayMethods(
  state: MeterState,
): Pick<
  Meter,
  | "begin"
  | "observe"
  | "onRequestStart"
  | "onRequestBytes"
  | "onRequestEnd"
  | "markDeliveryCut"
> {
  return {
    begin: (body) => {
      state.lastBeginBodyRef = body;
      startTrackedRequest(state, body);
    },
    observe: (chunk) => {
      _observeRawChunk(state, chunk);
    },
    onRequestStart: (event) => {
      _handleRelayStart(state, event);
    },
    onRequestBytes: (event) => {
      _handleRelayBytes(state, event);
    },
    onRequestEnd: (event) => {
      _handleRelayEnd(state, event);
    },
    markDeliveryCut: () => {
      state.deliveryCut = true;
    },
  };
}

/** Builds the pi-event and finalization methods for a `Meter` instance. */
function _createMeterLifecycleMethods(
  state: MeterState,
): Pick<
  Meter,
  | "event"
  | "recordProcessExit"
  | "initial"
  | "finish"
  | "isComplete"
  | "getFailureReasons"
> {
  return {
    event: (line) => {
      consumePiEventLine(state, line);
    },
    recordProcessExit: (info) => {
      state.processExit = { ...info };
    },
    initial: () => {
      if (state.initialInput === undefined) {
        throw new Error("No valid initial request has been measured yet.");
      }
      return structuredClone(state.initialInput);
    },
    finish: () => {
      return finalizeExecution(state);
    },
    isComplete: () => {
      return finalizeExecution(state).coverage === "complete";
    },
    getFailureReasons: () => {
      finalizeExecution(state);
      return [...state.lastFailureReasons];
    },
  };
}

/**
 * Creates a per-slot authoritative usage and event accounting meter for `arm`.
 * Reconciles relay SSE final usage frames (including compaction and drained
 * tails) against pi JSONL events without retaining raw prompt/reply content.
 *
 * @param arm Target evaluation arm (`"bare-pi"` or `"magpie-legacy"`).
 * @param options Optional path substitution overrides for fingerprinting.
 * @returns Stateful `Meter` instance.
 */
export function createMeter(
  arm: Arm,
  options: Readonly<MeasureInitialOptions> = {},
): Meter {
  const state = _createInitialState(arm, options);
  return {
    ..._createMeterRelayMethods(state),
    ..._createMeterLifecycleMethods(state),
  };
}
