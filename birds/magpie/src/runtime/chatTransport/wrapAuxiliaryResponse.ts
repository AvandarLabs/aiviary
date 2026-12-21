import { NULL_BODY_STATUSES } from "./chatTransport.constants.ts";
import type { AuxiliaryStreamOptions } from "./chatTransportInternal.types.ts";
import {
  cancelAuxiliaryReservation,
  completeAuxiliaryReservation,
  createTerminalBlockResponse,
  dropAuxiliaryReservation,
} from "./chatTransportResponseHelpers.ts";
import { isTransportActive } from "./chatTransportUrlHelpers.ts";
import { createAuxiliaryPassthroughStream } from "./createAuxiliaryPassthroughStream.ts";

/** Finalizes an auxiliary 2xx response that carries no readable body. */
async function _finalizeNullBodyAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Promise<Response> {
  const { state, response, reservation, callerSignal } = options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    dropAuxiliaryReservation(reservation);
    return createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (!isTransportActive(state)) {
    dropAuxiliaryReservation(reservation);
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  const outcome = await completeAuxiliaryReservation({
    state,
    reservation,
    callerSignal,
  });
  if (!outcome.ok) {
    return createTerminalBlockResponse({
      code: outcome.failure.code ?? "runtime-blocked",
      message: outcome.failure.message,
    });
  }
  return response;
}

/** Releases non-2xx auxiliary responses immediately or wraps 2xx streams. */
export function wrapAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Response | Promise<Response> {
  const { state, response, reservation, isStreamed } = options;
  if (!response.ok) {
    cancelAuxiliaryReservation({ state, reservation });
    return response;
  }
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    return _finalizeNullBodyAuxiliaryResponse(options);
  }
  const passthrough = createAuxiliaryPassthroughStream({
    state,
    reader: response.body.getReader(),
    reservation,
    isStreamed,
    callerSignal: options.callerSignal,
    combinedSignal: options.combinedSignal,
  });
  return new Response(passthrough, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
