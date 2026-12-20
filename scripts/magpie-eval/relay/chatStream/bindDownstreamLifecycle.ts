import type { IncomingMessage } from "node:http";
import type {
  ActiveChatState,
  RelayState,
  RelayWritableResponse,
} from "../relayTypes.ts";
import { awaitDownstreamEnd } from "./downstreamWriteHelpers.ts";
import type {
  DownstreamFlags,
  DownstreamLifecycle,
} from "./downstreamWriteHelpers.ts";

type CreateDownstreamLifecycleOptions = {
  flags: DownstreamFlags;
  onDrain: () => void;
  onDownstreamError: () => void;
  markTerminalDelivered: () => void;
  awaitDownstreamEnd: (onReady: () => void) => void;
};

type RegisterDownstreamHandlersOptions = {
  state: RelayState;
  response: RelayWritableResponse;
  chat: ActiveChatState;
  flags: DownstreamFlags;
  detach: (markInterrupted: boolean) => void;
  recordDownstreamError: () => void;
  onDownstreamError: () => void;
};

/** Marks `[DONE]` delivered only when downstream is still clean and open. */
function _markTerminalDeliveredIfOpen(
  options: Readonly<{
    state: RelayState;
    response: RelayWritableResponse;
    chat: ActiveChatState;
    flags: DownstreamFlags;
  }>,
): void {
  const { state, response, chat, flags } = options;
  if (
    flags.downstreamErrored ||
    state.deliveryCut ||
    response.destroyed ||
    !flags.downstreamOpen
  ) {
    return;
  }
  flags.terminalPendingDrain = false;
  chat.doneSentinelDelivered = true;
}

/**
 * Decrements pending write counters once a downstream write callback settles.
 */
function _decrementPendingWrites(
  flags: DownstreamFlags,
  afterSentinel: boolean,
): void {
  flags.pendingWrites = Math.max(0, flags.pendingWrites - 1);
  if (afterSentinel) {
    flags.pendingPostSentinelWrites = Math.max(
      0,
      flags.pendingPostSentinelWrites - 1,
    );
  }
}

/** Creates the `DownstreamLifecycle` facade over `flags` and callbacks. */
function _createDownstreamLifecycle(
  options: Readonly<CreateDownstreamLifecycleOptions>,
): DownstreamLifecycle {
  const { flags, onDrain, onDownstreamError, markTerminalDelivered } = options;
  return {
    onDrain,
    onDownstreamError,
    beginWrite: (afterSentinel) => {
      flags.pendingWrites += 1;
      if (afterSentinel) {
        flags.pendingPostSentinelWrites += 1;
      }
    },
    completeWrite: (afterSentinel) => {
      _decrementPendingWrites(flags, afterSentinel);
      flags.onDownstreamSettled?.();
    },
    failWrite: (afterSentinel) => {
      _decrementPendingWrites(flags, afterSentinel);
      onDownstreamError();
    },
    markTerminalPendingDrain: () => {
      flags.terminalPendingDrain = true;
    },
    markTerminalDelivered,
    isDownstreamOpen: () => {
      return flags.downstreamOpen;
    },
    wasInterrupted: () => {
      return flags.interrupted;
    },
    hadDownstreamError: () => {
      return flags.downstreamErrored;
    },
    awaitDownstreamEnd: options.awaitDownstreamEnd,
  };
}

/** Resumes `upstreamRes` if still open. */
function _resumeIfOpen(upstreamRes: IncomingMessage): void {
  if (!upstreamRes.destroyed) {
    upstreamRes.resume();
  }
}

/** Creates initial mutable downstream lifecycle flags for one response. */
function _createInitialDownstreamFlags(
  state: Readonly<RelayState>,
  response: RelayWritableResponse,
): DownstreamFlags {
  return {
    downstreamOpen: !state.deliveryCut && !response.destroyed,
    interrupted: state.deliveryCut || response.destroyed,
    downstreamErrored: false,
    terminalPendingDrain: false,
    pendingWrites: 0,
    pendingPostSentinelWrites: 0,
    upstreamEnded: false,
    onDownstreamSettled: undefined,
  };
}

/** Records a downstream error once (without re-notifying settlement). */
function _recordDownstreamErrorOnce(
  options: Readonly<{
    state: Readonly<RelayState>;
    chat: ActiveChatState;
    flags: DownstreamFlags;
    detach: (markInterrupted: boolean) => void;
  }>,
): void {
  const { state, chat, flags, detach } = options;
  if (state.deliveryCut || flags.downstreamErrored) {
    return;
  }
  flags.downstreamErrored = true;
  chat.doneSentinelDelivered = false;
  detach(true);
}

/** Detaches downstream delivery and resumes upstream so drain can finish. */
function _detachDownstream(
  options: Readonly<{
    upstreamRes: IncomingMessage;
    response: RelayWritableResponse;
    flags: DownstreamFlags;
    onDrain: () => void;
    markInterrupted: boolean;
  }>,
): void {
  const { upstreamRes, response, flags, onDrain, markInterrupted } = options;
  flags.interrupted = flags.interrupted || markInterrupted;
  flags.downstreamOpen = false;
  flags.terminalPendingDrain = false;
  response.off("drain", onDrain);
  _resumeIfOpen(upstreamRes);
}

/** Creates idempotent error recording and notification callbacks. */
function _createDownstreamErrorHandlers(
  options: Readonly<{
    state: Readonly<RelayState>;
    chat: ActiveChatState;
    flags: DownstreamFlags;
    detach: (markInterrupted: boolean) => void;
  }>,
): {
  recordDownstreamError: () => void;
  onDownstreamError: () => void;
} {
  const recordDownstreamError = (): void => {
    _recordDownstreamErrorOnce(options);
  };
  const onDownstreamError = (): void => {
    if (!options.state.deliveryCut) {
      recordDownstreamError();
      options.flags.onDownstreamSettled?.();
    }
  };
  return { recordDownstreamError, onDownstreamError };
}

/** Wires downstream `close`, `error`, and `chat.onCut` lifecycle callbacks. */
function _registerDownstreamEventHandlers(
  options: Readonly<RegisterDownstreamHandlersOptions>,
): void {
  const {
    state,
    response,
    chat,
    flags,
    detach,
    recordDownstreamError,
    onDownstreamError,
  } = options;
  response.once("close", () => {
    const closedWithPendingWrite =
      flags.pendingWrites > 0 && !chat.doneSentinelDelivered;
    const closedUnfinishedAfterEnd =
      flags.upstreamEnded &&
      response.writableFinished === false &&
      !chat.doneSentinelDelivered;
    if (
      !state.deliveryCut &&
      (closedWithPendingWrite || closedUnfinishedAfterEnd)
    ) {
      recordDownstreamError();
    } else {
      detach(
        flags.downstreamErrored ||
          (!response.writableEnded && !chat.doneSentinelDelivered),
      );
    }
    flags.onDownstreamSettled?.();
  });
  response.on("error", onDownstreamError);
  chat.onCut = () => {
    const cutBeforeClientFinished =
      flags.downstreamOpen || !chat.doneSentinelDelivered;
    const responseNotFinished =
      !response.writableEnded ||
      flags.pendingWrites > 0 ||
      response.writableFinished === false;
    detach(responseNotFinished && cutBeforeClientFinished);
    flags.onDownstreamSettled?.();
  };
}

/**
 * Binds downstream close/error/cut listeners and backpressure helpers for one
 * forwarded chat response. Called by `chatStream`.
 *
 * @param options Relay state, upstream response, downstream response, and chat.
 * @returns `DownstreamLifecycle` facade coordinating writes and EOF flush.
 */
export function bindDownstreamLifecycle(
  options: Readonly<{
    state: RelayState;
    upstreamRes: IncomingMessage;
    response: RelayWritableResponse;
    chat: ActiveChatState;
  }>,
): DownstreamLifecycle {
  const { state, upstreamRes, response, chat } = options;
  const flags = _createInitialDownstreamFlags(state, response);
  const markTerminalDelivered = (): void => {
    _markTerminalDeliveredIfOpen({ state, response, chat, flags });
  };
  const onDrain = (): void => {
    if (flags.terminalPendingDrain) {
      markTerminalDelivered();
    }
    _resumeIfOpen(upstreamRes);
  };
  const detach = (markInterrupted: boolean): void => {
    _detachDownstream({
      upstreamRes,
      response,
      flags,
      onDrain,
      markInterrupted,
    });
  };
  const { recordDownstreamError, onDownstreamError } =
    _createDownstreamErrorHandlers({ state, chat, flags, detach });
  const common = {
    state,
    response,
    chat,
    flags,
    detach,
    recordDownstreamError,
  };
  _registerDownstreamEventHandlers({ ...common, onDownstreamError });
  return _createDownstreamLifecycle({
    flags,
    onDrain,
    onDownstreamError,
    markTerminalDelivered,
    awaitDownstreamEnd: (onReady) => {
      awaitDownstreamEnd({ ...common, onReady });
    },
  });
}
