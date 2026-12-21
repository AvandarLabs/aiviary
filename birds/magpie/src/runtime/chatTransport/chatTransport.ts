import {
  CHAT_COMPLETIONS_URL,
  MAGPIE_TURN_CORRELATION_HEADER,
  TRANSPORT_RECORD_SYMBOL,
} from "./chatTransport.constants.ts";
import type {
  AttemptCorrelationResult,
  ChatModelCheckResult,
  ChatTransportAccounting,
  ChatTransportCleanup,
  ChatTransportDisposeOptions,
  ChatTransportSession,
  CompleteAttemptOptions,
  CorrelateAttemptInput,
  InstallChatTransportOptions,
  SessionCheckOutcome,
  SessionFailure,
  TurnCorrelator,
} from "./chatTransport.types.ts";
import type {
  CreateTransportCleanupOptions,
  DetachedGateState,
  FetchInput,
  TaggedFetch,
  TransportRecord,
  TransportState,
} from "./chatTransportInternal.types.ts";
import { createTerminalBlockResponse } from "./chatTransportResponseHelpers.ts";
import {
  extractRawUrl,
  isProviderUrlByPath,
  tryParseUrl,
} from "./chatTransportUrlHelpers.ts";
import { createTurnCorrelator } from "./createTurnCorrelator.ts";
import { hashChatPayload } from "./hashChatPayload.ts";
import { onGuardedFetch } from "./onGuardedFetch.ts";

export {
  CHAT_COMPLETIONS_URL,
  createTurnCorrelator,
  hashChatPayload,
  MAGPIE_TURN_CORRELATION_HEADER,
};

export type {
  AttemptCorrelationResult,
  ChatModelCheckResult,
  ChatTransportAccounting,
  ChatTransportCleanup,
  ChatTransportDisposeOptions,
  ChatTransportSession,
  CompleteAttemptOptions,
  CorrelateAttemptInput,
  InstallChatTransportOptions,
  SessionCheckOutcome,
  SessionFailure,
  TurnCorrelator,
};

/** Marks `state` disposed and aborts pending body reads. */
function _deactivateTransportState(state: TransportState): void {
  state.isDisposed = true;
  if (!state.disposeController.signal.aborted) {
    state.disposeController.abort(
      new Error(
        "Magpie chat transport is no longer active for the current session.",
      ),
    );
  }
}

/** Routes a fetch through a detached fail-closed admission gate. */
async function _onDetachedGateFetch(
  options: Readonly<{
    gateState: Readonly<DetachedGateState>;
    input: FetchInput;
    init: RequestInit | undefined;
  }>,
): Promise<Response> {
  const { gateState, input, init } = options;
  const rawUrl = extractRawUrl(input);
  const parsedUrl = tryParseUrl(rawUrl);
  if (!isProviderUrlByPath({ rawUrl, parsedUrl })) {
    return await gateState.baseFetch(input, init);
  }
  if (gateState.isSuperseded) {
    const latched = gateState.getFailure?.();
    if (latched !== undefined) {
      return createTerminalBlockResponse({
        code: latched.code ?? "runtime-blocked",
        message: latched.message,
      });
    }
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  const blockedError = gateState.onBlocked();
  const latched = gateState.getFailure?.();
  return createTerminalBlockResponse({
    code: latched?.code ?? "runtime-blocked",
    message: blockedError.message,
  });
}

/** Installs a tagged detached admission gate over `baseFetch`. */
function _installDetachedGateOnFetch(
  options: Readonly<{
    baseFetch: typeof fetch;
    onBlocked: () => Error;
    getFailure?: () => SessionFailure | undefined;
  }>,
): () => void {
  const gateState: DetachedGateState = {
    baseFetch: options.baseFetch,
    isSuperseded: false,
    onBlocked: options.onBlocked,
    getFailure: options.getFailure,
  };
  const gateFetch: TaggedFetch = (input, init) => {
    return _onDetachedGateFetch({ gateState, input, init });
  };
  Object.defineProperty(gateFetch, TRANSPORT_RECORD_SYMBOL, {
    value: {
      baseFetch: options.baseFetch,
      markSuperseded: () => {
        gateState.isSuperseded = true;
      },
    } satisfies TransportRecord,
    enumerable: false,
    configurable: false,
  });
  globalThis.fetch = gateFetch;
  return () => {
    gateState.isSuperseded = true;
    if (globalThis.fetch === gateFetch) {
      globalThis.fetch = options.baseFetch;
    }
  };
}

/** Builds the idempotent cleanup callback for an installed wrapper. */
function _createTransportCleanup(
  options: Readonly<CreateTransportCleanupOptions>,
): ChatTransportCleanup {
  return (disposeOptions) => {
    _deactivateTransportState(options.state);
    if (globalThis.fetch !== options.wrappedFetch) {
      return;
    }
    if (
      disposeOptions?.keepGate === true &&
      options.onGateBlocked !== undefined
    ) {
      _installDetachedGateOnFetch({
        baseFetch: options.baseFetch,
        onBlocked: options.onGateBlocked,
        getFailure: () => {
          return options.state.options.session.getFailure();
        },
      });
      return;
    }
    globalThis.fetch = options.baseFetch;
  };
}

/**
 * Installs a fail-closed process-lifetime admission gate on `globalThis.fetch`
 * without an active session, unwrapping any prior Magpie wrapper cleanly.
 */
export function installDetachedAdmissionGate(
  options: Readonly<{
    onBlocked: () => Error;
    getFailure?: () => SessionFailure | undefined;
  }>,
): () => void {
  const currentFetch = globalThis.fetch as TaggedFetch;
  const priorRecord = currentFetch[TRANSPORT_RECORD_SYMBOL];
  const baseFetch = priorRecord?.baseFetch ?? currentFetch;
  priorRecord?.markSuperseded();
  return _installDetachedGateOnFetch({
    baseFetch,
    onBlocked: options.onBlocked,
    getFailure: options.getFailure,
  });
}

/**
 * Installs Magpie's guarded provider chat transport on `globalThis.fetch`
 * without stacking over prior wrappers and returns an idempotent cleanup
 * callback that restores `fetch` or retains a detached admission gate.
 */
export function installChatTransport(
  options: Readonly<InstallChatTransportOptions>,
): ChatTransportCleanup {
  const currentFetch = globalThis.fetch as TaggedFetch;
  const priorRecord = currentFetch[TRANSPORT_RECORD_SYMBOL];
  const baseFetch = priorRecord?.baseFetch ?? currentFetch;
  priorRecord?.markSuperseded();

  const state: TransportState = {
    options,
    baseFetch,
    isDisposed: false,
    disposeController: new AbortController(),
  };

  const wrappedFetch: TaggedFetch = (input, init) => {
    return onGuardedFetch({ state, input, init });
  };
  Object.defineProperty(wrappedFetch, TRANSPORT_RECORD_SYMBOL, {
    value: {
      baseFetch,
      markSuperseded: () => {
        _deactivateTransportState(state);
      },
    } satisfies TransportRecord,
    enumerable: false,
    configurable: false,
  });

  globalThis.fetch = wrappedFetch;
  return _createTransportCleanup({
    state,
    wrappedFetch,
    baseFetch,
    onGateBlocked: options.onGateBlocked,
  });
}
