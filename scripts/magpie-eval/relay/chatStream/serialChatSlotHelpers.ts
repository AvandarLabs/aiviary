import type { ClientRequest } from "node:http";
import type { Socket } from "node:net";
import type {
  ActiveChatState,
  FinishChatSummary,
  RelayState,
  RelayWritableResponse,
} from "../relayTypes.ts";
import { sendJsonError } from "../upstream.ts";

const POST_DONE_WAIT_CAP_MS = 5_000;
const DEFAULT_DRAIN_WAIT_MS = 600_000;
const CUT_WAITER_FLUSH_GRACE_MS = 500;

/** Input options for constructing a mutable `ActiveChatState` record. */
export type CreateActiveChatOptions = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
  responseSocket: Socket | undefined;
  donePromise: Promise<void>;
  finish: (summary: Readonly<FinishChatSummary>) => void;
};

/** Emits `onRequestEnd` once and releases the active serial chat slot. */
function _completeChatSlot(
  state: RelayState,
  requestOrdinal: number,
  summary: Readonly<FinishChatSummary>,
): void {
  state.completedChatCount += 1;
  state.activeChat = undefined;
  state.chatClaimed = false;
  const drainFailed =
    summary.drainTimedOut || (summary.interrupted && !summary.endedCleanly);
  const drained =
    summary.interrupted && summary.endedCleanly && !summary.drainTimedOut;
  state.options.onRequestEnd?.({
    requestOrdinal,
    statusCode: summary.statusCode,
    interrupted: summary.interrupted,
    drained,
    drainFailed,
    error: summary.error,
  });
}

/**
 * Constructs the mutable active-chat tracking record for one forwarded chat
 * request. Called by `chatStream`.
 *
 * @param options Request ordinal, upstream request, socket, and settlement fn.
 * @returns Mutable `ActiveChatState`.
 */
export function createActiveChatState(
  options: Readonly<CreateActiveChatOptions>,
): ActiveChatState {
  const chat: ActiveChatState = {
    requestOrdinal: options.requestOrdinal,
    upstreamReq: options.upstreamReq,
    upstreamRes: undefined,
    responseSocket: options.responseSocket,
    donePromise: options.donePromise,
    doneSentinelDelivered: false,
    onSettledWake: undefined,
    onCut: () => {},
    onDrainTimeout: () => {
      options.finish({
        statusCode: chat.upstreamRes?.statusCode ?? 0,
        interrupted: true,
        endedCleanly: false,
        drainTimedOut: true,
        error: true,
      });
    },
  };
  return chat;
}

/**
 * Creates a single-fire chat completion callback and drain promise that wakes
 * any pending post-`[DONE]` waiter once the slot clears (`chatStream`).
 *
 * @param state Live relay state.
 * @param requestOrdinal Monotonic chat request ordinal.
 * @returns Drain promise and single-fire `finish` callback.
 */
export function createChatSettlement(
  state: RelayState,
  requestOrdinal: number,
): {
  donePromise: Promise<void>;
  finish: (summary: Readonly<FinishChatSummary>) => void;
} {
  let resolveDone: (() => void) | undefined;
  let settled = false;
  const donePromise = new Promise<void>((resolvePromise) => {
    resolveDone = resolvePromise;
  });
  const finish = (summary: Readonly<FinishChatSummary>): void => {
    if (settled) {
      return;
    }
    settled = true;
    const wakeWaiter = state.activeChat?.onSettledWake;
    if (state.activeChat !== undefined) {
      state.activeChat.onSettledWake = undefined;
    }
    _completeChatSlot(state, requestOrdinal, summary);
    wakeWaiter?.();
    resolveDone?.();
  };
  return { donePromise, finish };
}

/** Sends HTTP 503 for a cut post-`[DONE]` waiter and bounds socket close. */
function _sendCut503AndGuardClose(response: RelayWritableResponse): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  sendJsonError(response, 503, "relay_cut");
  const socket = response.socket;
  if (socket === null || socket === undefined || socket.destroyed) {
    return;
  }
  const fallbackDestroy = setTimeout(() => {
    if (!socket.destroyed) {
      socket.destroy();
    }
  }, CUT_WAITER_FLUSH_GRACE_MS);
  fallbackDestroy.unref();
  socket.once("close", () => {
    clearTimeout(fallbackDestroy);
  });
}

/** Awaits a finishing post-`[DONE]` upstream EOF, aborting on cut or close. */
async function _awaitFinishingChat(
  state: RelayState,
  active: ActiveChatState,
  response: RelayWritableResponse,
): Promise<void> {
  if (state.activeChat !== active) {
    return;
  }
  const waitMs = Math.min(
    state.options.drainTimeoutMs ?? DEFAULT_DRAIN_WAIT_MS,
    POST_DONE_WAIT_CAP_MS,
  );
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  try {
    await new Promise<void>((resolveWait) => {
      wake = resolveWait;
      active.onSettledWake = wake;
      state.pendingPostDoneWaiter = {
        response,
        onCut: () => {
          _sendCut503AndGuardClose(response);
          resolveWait();
        },
      };
      response.once("close", wake);
      timer = setTimeout(wake, waitMs);
      timer.unref();
    });
  } finally {
    clearTimeout(timer);
    if (wake !== undefined) {
      if (active.onSettledWake === wake) {
        active.onSettledWake = undefined;
      }
      response.off("close", wake);
    }
    if (state.pendingPostDoneWaiter?.response === response) {
      state.pendingPostDoneWaiter = undefined;
    }
  }
}

/**
 * Claims the serial chat slot, waiting briefly only when an active chat has
 * already flushed `[DONE]` and is awaiting upstream EOF. Called by
 * `handleChatRequest`.
 *
 * @param state Live relay state.
 * @param response Downstream writable response for error replies.
 * @returns `true` once the caller owns the serial chat slot.
 */
export async function claimSerialChatSlot(
  state: RelayState,
  response: RelayWritableResponse,
): Promise<boolean> {
  if (
    state.pendingPostDoneWaiter === undefined &&
    !state.chatClaimed &&
    state.activeChat === undefined
  ) {
    state.chatClaimed = true;
    return true;
  }
  const active = state.activeChat;
  if (
    state.pendingPostDoneWaiter !== undefined ||
    active === undefined ||
    !active.doneSentinelDelivered ||
    state.deliveryCut ||
    state.closed
  ) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return false;
  }
  await _awaitFinishingChat(state, active, response);
  if (state.deliveryCut || state.closed) {
    sendJsonError(response, 503, "relay_cut");
    return false;
  }
  if (response.destroyed) {
    return false;
  }
  if (state.chatClaimed || state.activeChat !== undefined) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return false;
  }
  state.chatClaimed = true;
  return true;
}
