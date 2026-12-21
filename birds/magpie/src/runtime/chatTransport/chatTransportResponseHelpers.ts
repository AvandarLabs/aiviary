import {
  RUN_ABORTED_HEADER,
  RUN_ABORTED_STATUS,
  RUN_ABORTED_TYPE,
  TERMINAL_BLOCK_HEADER,
  TERMINAL_BLOCK_STATUS,
  TERMINAL_BLOCK_TYPE,
} from "./chatTransport.constants.ts";
import type { SessionCheckOutcome } from "./chatTransport.types.ts";
import type {
  AuxiliaryReservationHandle,
  LatchFailureOptions,
  TransportState,
} from "./chatTransportInternal.types.ts";
import { isTransportActive, toAbortError } from "./chatTransportUrlHelpers.ts";

/** Builds a non-retryable HTTP 403 JSON response for terminal blocks. */
export function createTerminalBlockResponse(
  options: Readonly<{ code: string; message: string }>,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: options.message,
        type: TERMINAL_BLOCK_TYPE,
        code: options.code,
      },
    }),
    {
      status: TERMINAL_BLOCK_STATUS,
      statusText: "Forbidden",
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        [TERMINAL_BLOCK_HEADER]: options.code,
      },
    },
  );
}

/** Latches a sanitized transport failure and returns a terminal HTTP 403. */
export function latchAndBlock(
  options: Readonly<LatchFailureOptions>,
): Response {
  const failure = options.state.options.session.fail({
    available: false,
    code: options.code,
    message: options.message,
    fix: options.fix,
  });
  return createTerminalBlockResponse({
    code: failure?.code ?? options.code,
    message: failure?.message ?? options.message,
  });
}

/** Builds a non-retryable HTTP 499 JSON response for a canceled run. */
export function createRunAbortedResponse(reason: unknown): Response {
  const detail =
    reason instanceof Error && reason.message !== ""
      ? reason.message
      : "Magpie canceled the provider chat request because the active run was aborted.";
  return new Response(
    JSON.stringify({
      error: {
        message: detail,
        type: RUN_ABORTED_TYPE,
        code: "run-aborted",
      },
    }),
    {
      status: RUN_ABORTED_STATUS,
      statusText: "Client Closed Request",
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        [RUN_ABORTED_HEADER]: "true",
      },
    },
  );
}

/** Throws caller abort when linked, else returns non-retryable HTTP 499. */
export function abortForCanceledPreparedRun(
  options: Readonly<{
    callerSignal: AbortSignal | undefined;
    preparedRunSignal: AbortSignal;
  }>,
): Response {
  if (options.callerSignal?.aborted) {
    throw toAbortError(options.callerSignal.reason);
  }
  return createRunAbortedResponse(options.preparedRunSignal.reason);
}

/** Combines defined `AbortSignal` instances without wrapping a single one. */
export function combineOptionalSignals(
  signals: ReadonlyArray<AbortSignal | undefined>,
): AbortSignal | undefined {
  const defined = signals.filter((signal): signal is AbortSignal => {
    return signal !== undefined;
  });
  if (defined.length === 0) {
    return undefined;
  }
  return defined.length === 1 ? defined[0] : AbortSignal.any(defined);
}

/** Reads the prepared run's `AbortSignal` scoped to `correlationToken`. */
export function readPreparedRunSignal(
  options: Readonly<{
    state: Readonly<TransportState>;
    correlationToken: string | undefined;
  }>,
): AbortSignal | undefined {
  const { state, correlationToken } = options;
  if (state.options.getPreparedRunSignal === undefined) {
    return undefined;
  }
  if (
    state.options.correlateAttempt === undefined &&
    !state.options.session.getSnapshot().isGenerating
  ) {
    return undefined;
  }
  return state.options.getPreparedRunSignal(correlationToken);
}

/** Returns HTTP 403 if latched; otherwise throws on inactive guard or abort. */
export function checkActiveOrBlocked(
  options: Readonly<{
    state: Readonly<TransportState>;
    callerSignal: AbortSignal | undefined;
  }>,
): Response | undefined {
  const latched = options.state.options.session.getFailure();
  if (latched !== undefined) {
    return createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (!isTransportActive(options.state)) {
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  if (options.callerSignal?.aborted) {
    throw toAbortError(options.callerSignal.reason);
  }
  if (options.state.options.session.signal.aborted) {
    throw toAbortError(options.state.options.session.signal.reason);
  }
  return undefined;
}

/** Drops an auxiliary reservation handle without calling `cancelAttempt`. */
export function dropAuxiliaryReservation(
  reservation: AuxiliaryReservationHandle | undefined,
): void {
  if (reservation === undefined) {
    return;
  }
  reservation.isSettled = true;
  reservation.isReserved = false;
}

/** Settles an auxiliary stream's exact reservation via cancel at most once. */
export function cancelAuxiliaryReservation(
  options: Readonly<{
    state: Readonly<TransportState>;
    reservation: AuxiliaryReservationHandle | undefined;
  }>,
): void {
  const { state, reservation } = options;
  if (reservation === undefined || reservation.isSettled) {
    return;
  }
  reservation.isSettled = true;
  if (!reservation.isReserved) {
    return;
  }
  reservation.isReserved = false;
  if (
    isTransportActive(state) &&
    state.options.session.getFailure() === undefined
  ) {
    state.options.session.cancelAttempt(reservation.token);
  }
}

/** Completes an auxiliary stream's exact reservation token at most once. */
export async function completeAuxiliaryReservation(
  options: Readonly<{
    state: Readonly<TransportState>;
    reservation: AuxiliaryReservationHandle;
    callerSignal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { state, reservation, callerSignal } = options;
  try {
    const outcome = await state.options.session.complete({
      signal: callerSignal,
      reservationToken: reservation.token,
    });
    dropAuxiliaryReservation(reservation);
    return outcome;
  } catch (error: unknown) {
    cancelAuxiliaryReservation({ state, reservation });
    throw error;
  }
}
