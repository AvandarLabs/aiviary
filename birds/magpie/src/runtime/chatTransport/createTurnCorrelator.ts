import {
  MAX_TRACKED_AUXILIARY_TOKENS,
  MULTIPLE_PENDING_HEADERS_MESSAGE,
  PENDING_HEADER_OVERFLOW_MESSAGE,
} from "./chatTransport.constants.ts";
import type {
  AttemptCorrelationResult,
  CorrelateAttemptInput,
  TurnCorrelator,
} from "./chatTransport.types.ts";
import type {
  CreatePreparedTurnOptions,
  PreparedTurnRecord,
  TurnCorrelatorState,
} from "./chatTransportInternal.types.ts";
import { hashChatPayload } from "./hashChatPayload.ts";

/** Records a Magpie-issued auxiliary nonce in a bounded FIFO set. */
function _rememberAuxiliaryToken(
  options: Readonly<{ tokens: Set<string>; token: string }>,
): void {
  options.tokens.delete(options.token);
  options.tokens.add(options.token);
  if (options.tokens.size > MAX_TRACKED_AUXILIARY_TOKENS) {
    const oldest = options.tokens.values().next().value;
    if (oldest !== undefined) {
      options.tokens.delete(oldest);
    }
  }
}

/** Moves an iterable of issued nonces into `auxiliaryHeaderTokens`. */
function _retireTokensToAuxiliary(
  options: Readonly<{
    tokens: Iterable<string>;
    auxiliaryHeaderTokens: Set<string>;
  }>,
): void {
  Array.from(options.tokens).forEach((token) => {
    _rememberAuxiliaryToken({ tokens: options.auxiliaryHeaderTokens, token });
  });
}

/** Claims the primary slot on `turn` and returns its single-settle hook. */
function _claimCorrelatedPrimary(
  options: Readonly<{
    turn: PreparedTurnRecord;
    payloadHash: string;
    shouldRecomputeEstimate: boolean;
  }>,
): AttemptCorrelationResult {
  const { turn, payloadHash, shouldRecomputeEstimate } = options;
  turn.inFlightPrimaryCount += 1;
  turn.hasAdmittedPrimary = true;
  turn.admittedPayloadHash = payloadHash;
  if (shouldRecomputeEstimate) {
    turn.estimatedPayloadHash = payloadHash;
  }
  let settled = false;
  return {
    kind: "primary",
    shouldRecomputeEstimate,
    onAttemptSettled: (succeeded2xx) => {
      if (settled) {
        return;
      }
      settled = true;
      turn.inFlightPrimaryCount = Math.max(0, turn.inFlightPrimaryCount - 1);
      if (succeeded2xx) {
        turn.hasCompletedPrimaryResponse = true;
      }
    },
  };
}

/** Validates that a tagged primary token matches and is not duplicated. */
function _findTaggedPrimaryConflict(
  options: Readonly<{
    turn: Readonly<PreparedTurnRecord>;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): string | undefined {
  const { turn, input } = options;
  if (
    turn.headerToken === undefined ||
    input.correlationToken !== turn.headerToken
  ) {
    return (
      turn.ambiguityMessage ??
      "Magpie blocked a provider request with an unexpected turn correlation token."
    );
  }
  if (turn.inFlightPrimaryCount > 0 || turn.hasCompletedPrimaryResponse) {
    return "Magpie blocked an ambiguous duplicate primary provider request.";
  }
  if (
    turn.hasAdmittedPrimary &&
    turn.admittedPayloadHash !== input.payloadHash
  ) {
    return "Magpie blocked a retried primary provider request whose payload changed unexpectedly.";
  }
  return undefined;
}

/** Correlates a physical attempt carrying an explicit header nonce. */
function _correlateTaggedAttempt(
  options: Readonly<{
    turn: PreparedTurnRecord;
    auxiliaryHeaderTokens: ReadonlySet<string>;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): AttemptCorrelationResult {
  const { turn, auxiliaryHeaderTokens, input } = options;
  const { correlationToken } = input;
  if (
    correlationToken !== undefined &&
    auxiliaryHeaderTokens.has(correlationToken)
  ) {
    return { kind: "auxiliary" };
  }
  if (
    correlationToken !== undefined &&
    turn.ambiguousHeaderTokens.has(correlationToken)
  ) {
    return {
      kind: "reject-ambiguous",
      message: turn.ambiguityMessage ?? MULTIPLE_PENDING_HEADERS_MESSAGE,
    };
  }
  const conflict = _findTaggedPrimaryConflict({ turn, input });
  if (conflict !== undefined) {
    return { kind: "reject-ambiguous", message: conflict };
  }
  return _claimCorrelatedPrimary({
    turn,
    payloadHash: input.payloadHash,
    shouldRecomputeEstimate: input.payloadHash !== turn.estimatedPayloadHash,
  });
}

/** Correlates a physical attempt that arrived without a correlation header. */
function _correlateHeaderlessAttempt(
  turn: Readonly<PreparedTurnRecord>,
): AttemptCorrelationResult {
  if (turn.headerToken === undefined) {
    return {
      kind: "reject-ambiguous",
      message:
        turn.ambiguityMessage ??
        "Magpie blocked an ambiguous overlapping provider request without turn correlation.",
    };
  }
  return { kind: "auxiliary" };
}

/** Initializes a prepared-turn record from its payload hash and nonces. */
function _createPreparedTurnRecord(
  options: Readonly<CreatePreparedTurnOptions>,
): PreparedTurnRecord {
  return {
    headerToken: options.headerToken,
    ambiguousHeaderTokens: options.ambiguousHeaderTokens,
    ambiguityMessage: options.ambiguityMessage,
    estimatedPayloadHash: options.payloadHash,
    admittedPayloadHash: undefined,
    inFlightPrimaryCount: 0,
    hasAdmittedPrimary: false,
    hasCompletedPrimaryResponse: false,
  };
}

/** Retires all pending nonces in `state` into auxiliary tracking. */
function _retirePendingHeadersInState(state: TurnCorrelatorState): void {
  _retireTokensToAuxiliary({
    tokens: state.pendingHeaderTokens.splice(0),
    auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
  });
  state.hasPendingHeaderOverflow = false;
}

/** Claims a single pending nonce or fails closed on ambiguous overlap. */
function _claimPendingPrimaryTokens(state: TurnCorrelatorState): {
  headerToken: string | undefined;
  ambiguousHeaderTokens: Set<string>;
  ambiguityMessage: string | undefined;
} {
  const pending = state.pendingHeaderTokens.splice(0);
  if (state.hasPendingHeaderOverflow) {
    return {
      headerToken: undefined,
      ambiguousHeaderTokens: new Set(pending),
      ambiguityMessage: PENDING_HEADER_OVERFLOW_MESSAGE,
    };
  }
  if (pending.length === 1) {
    return {
      headerToken: pending[0],
      ambiguousHeaderTokens: new Set(),
      ambiguityMessage: undefined,
    };
  }
  return {
    headerToken: undefined,
    ambiguousHeaderTokens: new Set(pending),
    ambiguityMessage:
      pending.length > 1 ? MULTIPLE_PENDING_HEADERS_MESSAGE : undefined,
  };
}

/** Retires a pending nonce only when its own tagged unbound fetch runs. */
function _consumeUnboundPendingToken(
  options: Readonly<{
    state: TurnCorrelatorState;
    correlationToken: string | undefined;
  }>,
): void {
  const { state, correlationToken } = options;
  if (correlationToken === undefined) {
    return;
  }
  const index = state.pendingHeaderTokens.indexOf(correlationToken);
  if (index !== -1) {
    state.pendingHeaderTokens.splice(index, 1);
    _rememberAuxiliaryToken({
      tokens: state.auxiliaryHeaderTokens,
      token: correlationToken,
    });
  }
}

/** Records a newly issued header nonce into auxiliary or pending storage. */
function _recordIssuedHeaderToken(
  options: Readonly<{ state: TurnCorrelatorState; token: string }>,
): void {
  const { state, token } = options;
  if (state.preparedTurn !== undefined) {
    _rememberAuxiliaryToken({ tokens: state.auxiliaryHeaderTokens, token });
    return;
  }
  state.pendingHeaderTokens.push(token);
  if (state.pendingHeaderTokens.length > MAX_TRACKED_AUXILIARY_TOKENS) {
    state.pendingHeaderTokens.shift();
    state.hasPendingHeaderOverflow = true;
  }
}

/** Routes one physical correlation lookup against `preparedTurn` state. */
function _correlateWithState(
  options: Readonly<{
    state: TurnCorrelatorState;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): AttemptCorrelationResult {
  const { state, input } = options;
  if (state.preparedTurn === undefined) {
    _consumeUnboundPendingToken({
      state,
      correlationToken: input.correlationToken,
    });
    return { kind: "auxiliary" };
  }
  return input.correlationToken !== undefined
    ? _correlateTaggedAttempt({
        turn: state.preparedTurn,
        auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
        input,
      })
    : _correlateHeaderlessAttempt(state.preparedTurn);
}

/** Begins tracking a prepared turn inside `state` using pending nonces. */
function _beginPreparedTurnInState(
  options: Readonly<{
    state: TurnCorrelatorState;
    payload: Readonly<{
      messages: readonly unknown[];
      tools?: readonly unknown[];
    }>;
  }>,
): void {
  if (options.state.preparedTurn !== undefined) {
    _retireTokensToAuxiliary({
      tokens: options.state.preparedTurn.ambiguousHeaderTokens,
      auxiliaryHeaderTokens: options.state.auxiliaryHeaderTokens,
    });
  }
  const claimed = _claimPendingPrimaryTokens(options.state);
  options.state.preparedTurn = _createPreparedTurnRecord({
    headerToken: claimed.headerToken,
    ambiguousHeaderTokens: claimed.ambiguousHeaderTokens,
    ambiguityMessage: claimed.ambiguityMessage,
    payloadHash: hashChatPayload(options.payload),
  });
}

/** Returns true when a request belongs to or overlaps the prepared turn. */
function _matchesPreparedTurnInState(
  options: Readonly<{
    state: Readonly<TurnCorrelatorState>;
    correlationToken: string | undefined;
  }>,
): boolean {
  const { preparedTurn, auxiliaryHeaderTokens } = options.state;
  if (preparedTurn === undefined) {
    return false;
  }
  if (options.correlationToken !== undefined) {
    return !auxiliaryHeaderTokens.has(options.correlationToken);
  }
  return preparedTurn.headerToken === undefined;
}

/** Clears the active prepared turn and retires unused nonces to auxiliary. */
function _clearCorrelatorState(state: TurnCorrelatorState): void {
  if (state.preparedTurn !== undefined) {
    _retireTokensToAuxiliary({
      tokens: state.preparedTurn.ambiguousHeaderTokens,
      auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
    });
  }
  state.preparedTurn = undefined;
  _retirePendingHeadersInState(state);
}

/**
 * Creates the single production turn correlator used by `bindSession` and
 * correlation tests to distinguish primary turns, retries, and auxiliary calls.
 */
export function createTurnCorrelator(): TurnCorrelator {
  const state: TurnCorrelatorState = {
    pendingHeaderTokens: [],
    hasPendingHeaderOverflow: false,
    auxiliaryHeaderTokens: new Set<string>(),
    preparedTurn: undefined,
  };

  return {
    recordHeaderToken: (token) => {
      _recordIssuedHeaderToken({ state, token });
    },
    recordAuxiliaryHeaderToken: (token) => {
      _rememberAuxiliaryToken({ tokens: state.auxiliaryHeaderTokens, token });
    },
    beginPreparedTurn: (payload) => {
      _beginPreparedTurnInState({ state, payload });
    },
    correlate: (input) => {
      return _correlateWithState({ state, input });
    },
    hasConfirmedPrimaryResponse: () => {
      return state.preparedTurn?.hasCompletedPrimaryResponse === true;
    },
    isPrepared: () => {
      return state.preparedTurn !== undefined;
    },
    matchesPreparedTurn: (correlationToken) => {
      return _matchesPreparedTurnInState({ state, correlationToken });
    },
    getPreparedAmbiguity: () => {
      return state.preparedTurn?.ambiguityMessage;
    },
    clearPendingHeader: () => {
      _retirePendingHeadersInState(state);
    },
    clear: () => {
      _clearCorrelatorState(state);
    },
  };
}
