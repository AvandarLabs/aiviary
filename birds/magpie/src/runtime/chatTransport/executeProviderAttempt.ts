import type { Dispatcher } from "undici";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { CHAT_COMPLETIONS_URL } from "./chatTransport.constants.ts";
import type { SessionCheckOutcome } from "./chatTransport.types.ts";
import type {
  AcquireAttemptOptions,
  AttemptReservationResult,
  AuxiliaryReservationHandle,
  BeforeAttemptErrorOptions,
  DispatcherFetchInit,
  ForwardErrorOptions,
  ForwardSnapshotOptions,
  PostResponseOptions,
  RecheckPreSendOptions,
  RequestSnapshot,
  SendAttemptOptions,
} from "./chatTransportInternal.types.ts";
import {
  abortForCanceledPreparedRun,
  cancelAuxiliaryReservation,
  checkActiveOrBlocked,
  combineOptionalSignals,
  createRunAbortedResponse,
  createTerminalBlockResponse,
  dropAuxiliaryReservation,
  latchAndBlock,
} from "./chatTransportResponseHelpers.ts";
import {
  cancelResponseBody,
  evaluateModelLock,
  isRedirectError,
  isRedirectResponse,
  isTransportActive,
  toAbortError,
} from "./chatTransportUrlHelpers.ts";
import { wrapAuxiliaryResponse } from "./wrapAuxiliaryResponse.ts";

/** Builds a private forwarded `RequestInit` from the immutable snapshot. */
function _buildForwardInit(
  options: Readonly<{
    snapshot: Readonly<RequestSnapshot>;
    dispatcher: Dispatcher;
    signal: AbortSignal;
  }>,
): DispatcherFetchInit {
  const { snapshot, dispatcher, signal } = options;
  const headers = new Headers(
    snapshot.headers.map(([key, value]): [string, string] => {
      return [key, value];
    }),
  );
  return {
    ...snapshot.requestOptions,
    method: snapshot.method,
    headers,
    body: snapshot.bodyBytes.slice(),
    dispatcher,
    redirect: "manual",
    signal,
  };
}

/** Classifies a fetch rejection without latching ordinary transport errors. */
function _onForwardError(options: Readonly<ForwardErrorOptions>): Response {
  const { state, error, callerSignal, preparedRunSignal, reservation } =
    options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    dropAuxiliaryReservation(reservation);
    return createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (callerSignal?.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    throw toAbortError(callerSignal.reason);
  }
  if (preparedRunSignal?.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    return createRunAbortedResponse(preparedRunSignal.reason);
  }
  if (!isTransportActive(state) || state.options.session.signal.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    throw toAbortError(state.options.session.signal.reason);
  }
  if (isRedirectError(error)) {
    dropAuxiliaryReservation(reservation);
    return latchAndBlock({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked a redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  cancelAuxiliaryReservation({ state, reservation });
  throw error;
}

/** Cancels response on abort, inactive transport, or existing latch. */
function _rejectIfResponseInactiveOrLatched(
  options: Readonly<PostResponseOptions>,
): Response | undefined {
  const { state, response, callerSignal, preparedRunSignal, reservation } =
    options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    dropAuxiliaryReservation(reservation);
    cancelResponseBody(response);
    return createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (callerSignal?.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    cancelResponseBody(response);
    throw toAbortError(callerSignal.reason);
  }
  if (preparedRunSignal?.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    cancelResponseBody(response);
    return createRunAbortedResponse(preparedRunSignal.reason);
  }
  if (!isTransportActive(state) || state.options.session.signal.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    cancelResponseBody(response);
    return checkActiveOrBlocked({ state, callerSignal });
  }
  return undefined;
}

/** Rejects aborted, stale, redirected, or lock-drifted provider responses. */
function _rejectIfResponseBlocked(
  options: Readonly<PostResponseOptions>,
): Response | undefined {
  const preCheckBlock = _rejectIfResponseInactiveOrLatched(options);
  if (preCheckBlock !== undefined) {
    return preCheckBlock;
  }
  const { state, response, reservation } = options;
  if (isRedirectResponse(response)) {
    dropAuxiliaryReservation(reservation);
    const blocked = latchAndBlock({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked an HTTP ${response.status} redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
    cancelResponseBody(response);
    return blocked;
  }
  if (!evaluateModelLock(state.options.checkModel).ok) {
    dropAuxiliaryReservation(reservation);
    const blocked = latchAndBlock({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat response because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
    cancelResponseBody(response);
    return blocked;
  }
  return undefined;
}

/** Inspects a fetched response before handing it to the SDK. */
function _finalizeProviderResponse(
  options: Readonly<PostResponseOptions>,
): Response | Promise<Response> {
  const blocked = _rejectIfResponseBlocked(options);
  if (blocked !== undefined) {
    return blocked;
  }
  return options.reservation === undefined
    ? options.response
    : wrapAuxiliaryResponse({
        state: options.state,
        response: options.response,
        reservation: options.reservation,
        isStreamed: options.isStreamed,
        callerSignal: options.callerSignal,
        combinedSignal: options.combinedSignal,
      });
}

/** Rechecks ownership, latch, cancellation, and lock immediately pre-send. */
function _recheckImmediatelyBeforeSend(
  options: Readonly<RecheckPreSendOptions>,
): Response | undefined {
  const { state, callerSignal, preparedRunSignal, reservation } = options;
  let blocked: Response | undefined;
  try {
    blocked = checkActiveOrBlocked({ state, callerSignal });
  } catch (error: unknown) {
    cancelAuxiliaryReservation({ state, reservation });
    throw error;
  }
  if (blocked !== undefined) {
    dropAuxiliaryReservation(reservation);
    return blocked;
  }
  if (preparedRunSignal?.aborted) {
    cancelAuxiliaryReservation({ state, reservation });
    return abortForCanceledPreparedRun({ callerSignal, preparedRunSignal });
  }
  if (!evaluateModelLock(state.options.checkModel).ok) {
    dropAuxiliaryReservation(reservation);
    return latchAndBlock({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Converts a latched or run-aborted `beforeAttempt` rejection cleanly. */
function _classifyBeforeAttemptError(
  options: Readonly<BeforeAttemptErrorOptions>,
): AttemptReservationResult {
  const latched = options.state.options.session.getFailure();
  if (latched !== undefined && options.callerSignal?.aborted !== true) {
    return {
      ok: false,
      response: createTerminalBlockResponse({
        code: latched.code ?? "runtime-blocked",
        message: latched.message,
      }),
    };
  }
  if (
    options.preparedRunSignal?.aborted === true &&
    options.callerSignal?.aborted !== true
  ) {
    return {
      ok: false,
      response: createRunAbortedResponse(options.preparedRunSignal.reason),
    };
  }
  throw options.error;
}

/** Runs `beforeAttempt()` with an explicit token for auxiliary streams. */
async function _acquireAttemptReservation(
  options: Readonly<AcquireAttemptOptions>,
): Promise<AttemptReservationResult> {
  const { state, callerSignal, preparedRunSignal, isNormalTurn } = options;
  const reservation: AuxiliaryReservationHandle | undefined = isNormalTurn
    ? undefined
    : { token: {}, isReserved: false, isSettled: false };
  const signal = combineOptionalSignals([callerSignal, preparedRunSignal]);
  let outcome: SessionCheckOutcome;
  try {
    outcome = await state.options.session.beforeAttempt(
      reservation === undefined
        ? signal
        : { signal, reservationToken: reservation.token },
    );
  } catch (error: unknown) {
    dropAuxiliaryReservation(reservation);
    return _classifyBeforeAttemptError({
      state,
      callerSignal,
      preparedRunSignal,
      error,
    });
  }
  if (!outcome.ok) {
    dropAuxiliaryReservation(reservation);
    return {
      ok: false,
      response: createTerminalBlockResponse({
        code: outcome.failure.code ?? "runtime-blocked",
        message: outcome.failure.message,
      }),
    };
  }
  if (reservation !== undefined) {
    reservation.isReserved = true;
  }
  return { ok: true, reservation };
}

/** Forwards the immutable snapshot through `baseFetch` and checks response. */
async function _forwardProviderSnapshot(
  options: Readonly<ForwardSnapshotOptions>,
): Promise<Response> {
  const { state, snapshot, callerSignal, preparedRunSignal, reservation } =
    options;
  const combinedSignal =
    combineOptionalSignals([
      state.options.session.signal,
      callerSignal,
      preparedRunSignal,
    ]) ?? state.options.session.signal;
  let response: Response;
  try {
    response = await state.baseFetch(
      snapshot.url,
      _buildForwardInit({
        snapshot,
        dispatcher: state.options.dispatcher,
        signal: combinedSignal,
      }),
    );
  } catch (error: unknown) {
    return _onForwardError({
      state,
      error,
      callerSignal,
      preparedRunSignal,
      reservation,
    });
  }
  return _finalizeProviderResponse({
    state,
    response,
    isStreamed: snapshot.isStreamed,
    callerSignal,
    preparedRunSignal,
    combinedSignal,
    reservation,
  });
}

/** Runs pre-attempt check, rechecks gates, sends snapshot, checks response. */
export async function executeProviderAttempt(
  options: Readonly<SendAttemptOptions>,
): Promise<Response> {
  const { state, snapshot, isNormalTurn, preparedRunSignal } = options;
  const { callerSignal } = snapshot;
  const acquired = await _acquireAttemptReservation({
    state,
    callerSignal,
    preparedRunSignal,
    isNormalTurn,
  });
  if (!acquired.ok) {
    return acquired.response;
  }
  const preSendBlock = _recheckImmediatelyBeforeSend({
    state,
    callerSignal,
    preparedRunSignal,
    reservation: acquired.reservation,
  });
  if (preSendBlock !== undefined) {
    return preSendBlock;
  }
  return _forwardProviderSnapshot({
    state,
    snapshot,
    callerSignal,
    preparedRunSignal,
    reservation: acquired.reservation,
  });
}
