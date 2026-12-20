import type { IncomingMessage } from "node:http";
import type {
  ActiveChatState,
  FinishChatSummary,
  RelayState,
  RelayWritableResponse,
} from "../relayTypes.ts";

const DOWNSTREAM_FLUSH_TIMEOUT_MS = 5_000;
const DEFAULT_DRAIN_WAIT_MS = 600_000;

/** Lifecycle callbacks managing downstream delivery, backpressure, and EOF. */
export type DownstreamLifecycle = {
  onDrain: () => void;
  onDownstreamError: () => void;
  beginWrite: (afterSentinel: boolean) => void;
  completeWrite: (afterSentinel: boolean) => void;
  failWrite: (afterSentinel: boolean) => void;
  markTerminalPendingDrain: () => void;
  markTerminalDelivered: () => void;
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
  hadDownstreamError: () => boolean;
  awaitDownstreamEnd: (onReady: () => void) => void;
};

/**
 * Mutable downstream write and close state owned by `bindDownstreamLifecycle`.
 */
export type DownstreamFlags = {
  downstreamOpen: boolean;
  interrupted: boolean;
  downstreamErrored: boolean;
  terminalPendingDrain: boolean;
  pendingWrites: number;
  pendingPostSentinelWrites: number;
  upstreamEnded: boolean;
  onDownstreamSettled: (() => void) | undefined;
};

/** Shared options for upstream stream/EOF handlers in `chatStream`. */
export type AttachUpstreamHandlersOptions = {
  state: RelayState;
  statusCode: number;
  upstreamRes: IncomingMessage;
  response: RelayWritableResponse;
  lifecycle: DownstreamLifecycle;
  onFinished: (summary: Readonly<FinishChatSummary>) => void;
};

/** Options passed to `writeDownstreamChunk` from `chatStream`. */
export type WriteDownstreamChunkOptions = {
  chunk: Buffer;
  becameDone: boolean;
  afterSentinel: boolean;
  upstreamRes: IncomingMessage;
  response: RelayWritableResponse;
  lifecycle: DownstreamLifecycle;
};

/** Options passed to `awaitDownstreamEnd` from `bindDownstreamLifecycle`. */
export type AwaitDownstreamEndOptions = {
  state: RelayState;
  response: RelayWritableResponse;
  chat: ActiveChatState;
  flags: DownstreamFlags;
  detach: (markInterrupted: boolean) => void;
  recordDownstreamError: () => void;
  onReady: () => void;
};

type FinalizeDownstreamWriteResultOptions = {
  becameDone: boolean;
  wroteImmediately: boolean;
  callbackOkBeforeReturn: boolean;
  upstreamRes: IncomingMessage;
  response: RelayWritableResponse;
  lifecycle: DownstreamLifecycle;
};

/** Writes response status and safe content-type header when open. */
export function writeDownstreamHead(
  options: Readonly<{
    upstreamRes: IncomingMessage;
    response: RelayWritableResponse;
    status: number;
  }>,
): void {
  const contentType = options.upstreamRes.headers["content-type"];
  const headers: Record<string, string> = {};
  if (typeof contentType === "string") {
    headers["content-type"] = contentType;
  }
  options.response.writeHead(options.status, headers);
}

/** Finalizes downstream response on clean upstream EOF and awaits flush. */
export function endDownstreamOnUpstreamEof(
  options: Readonly<AttachUpstreamHandlersOptions>,
  publishCleanEnd: () => void,
): void {
  const { lifecycle, response, state } = options;
  const canEndDownstream =
    lifecycle.isDownstreamOpen() && !state.deliveryCut && !response.destroyed;
  if (!canEndDownstream) {
    lifecycle.awaitDownstreamEnd(publishCleanEnd);
    return;
  }
  try {
    response.end();
  } catch {
    lifecycle.onDownstreamError();
    publishCleanEnd();
    return;
  }
  lifecycle.awaitDownstreamEnd(publishCleanEnd);
}

/** Applies backpressure pause and terminal delivery state after `write()`. */
function _finalizeDownstreamWriteResult(
  options: Readonly<FinalizeDownstreamWriteResultOptions>,
): void {
  const { becameDone, wroteImmediately, callbackOkBeforeReturn } = options;
  if (becameDone && !wroteImmediately) {
    options.lifecycle.markTerminalPendingDrain();
  } else if (becameDone && callbackOkBeforeReturn) {
    options.lifecycle.markTerminalDelivered();
  }
  if (
    !wroteImmediately &&
    options.lifecycle.isDownstreamOpen() &&
    !options.response.destroyed
  ) {
    options.upstreamRes.pause();
    options.response.once("drain", options.lifecycle.onDrain);
  }
}

/**
 * Writes one chunk downstream while tracking backpressure and requiring flush
 * or write callback confirmation before marking `[DONE]` delivered. Used by
 * `chatStream`.
 *
 * @param options Chunk bytes, sentinel flags, upstream stream, and lifecycle.
 */
export function writeDownstreamChunk(
  options: Readonly<WriteDownstreamChunkOptions>,
): void {
  const { chunk, becameDone, afterSentinel, upstreamRes, response, lifecycle } =
    options;
  let writeReturned = false;
  let wroteImmediately = false;
  let callbackOkBeforeReturn = false;
  let writeSettled = false;
  lifecycle.beginWrite(afterSentinel);
  const onWriteDone = (writeError?: Error | null): void => {
    if (writeSettled) {
      return;
    }
    writeSettled = true;
    if (writeError !== null && writeError !== undefined) {
      lifecycle.failWrite(afterSentinel);
      return;
    }
    if (becameDone && !writeReturned) {
      callbackOkBeforeReturn = true;
    } else if (becameDone && wroteImmediately) {
      lifecycle.markTerminalDelivered();
    }
    lifecycle.completeWrite(afterSentinel);
  };
  try {
    wroteImmediately = response.write(chunk, onWriteDone);
  } catch {
    if (!writeSettled) {
      writeSettled = true;
      lifecycle.failWrite(afterSentinel);
    }
    return;
  }
  writeReturned = true;
  _finalizeDownstreamWriteResult({
    becameDone,
    wroteImmediately,
    callbackOkBeforeReturn,
    upstreamRes,
    response,
    lifecycle,
  });
}

/**
 * Checks whether pending downstream writes and `response.end()` have settled.
 */
function _isDownstreamEndSettled(
  state: Readonly<RelayState>,
  response: RelayWritableResponse,
  flags: Readonly<DownstreamFlags>,
): boolean {
  if (flags.downstreamErrored || state.deliveryCut) {
    return true;
  }
  if (flags.pendingPostSentinelWrites > 0) {
    return false;
  }
  if (!flags.downstreamOpen || response.destroyed) {
    return true;
  }
  if (flags.pendingWrites > 0) {
    return false;
  }
  return response.writableFinished !== false;
}

/**
 * Classifies response destruction before close with unconfirmed writes at EOF.
 */
function _reconcileDestroyedAtEof(
  options: Readonly<AwaitDownstreamEndOptions>,
): void {
  const { state, response, chat, flags, detach, recordDownstreamError } =
    options;
  if (
    state.deliveryCut ||
    flags.downstreamErrored ||
    !response.destroyed ||
    chat.doneSentinelDelivered
  ) {
    return;
  }
  if (flags.pendingWrites > 0) {
    recordDownstreamError();
    return;
  }
  if (!response.writableEnded) {
    detach(true);
  }
}

/** Handles downstream flush timeout by marking error and destroying socket. */
function _onDownstreamFlushTimeout(
  options: Readonly<AwaitDownstreamEndOptions>,
  finishWait: () => void,
): void {
  const { response, detach, recordDownstreamError } = options;
  recordDownstreamError();
  detach(true);
  if (!response.destroyed) {
    response.destroy();
  }
  finishWait();
}

/**
 * Waits for pending downstream writes and `finish` with bounded timeout
 * handling before completing a chat slot. Called by `bindDownstreamLifecycle`.
 *
 * @param options Relay state, response, flags, error hooks, and ready callback.
 */
export function awaitDownstreamEnd(
  options: Readonly<AwaitDownstreamEndOptions>,
): void {
  const { state, response, flags, onReady } = options;
  flags.upstreamEnded = true;
  _reconcileDestroyedAtEof(options);
  if (_isDownstreamEndSettled(state, response, flags)) {
    onReady();
    return;
  }
  let done = false;
  const finishWait = (): void => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(flushTimer);
    response.off("finish", checkSettled);
    flags.onDownstreamSettled = undefined;
    onReady();
  };
  const checkSettled = (): void => {
    _reconcileDestroyedAtEof(options);
    if (_isDownstreamEndSettled(state, response, flags)) {
      finishWait();
    }
  };
  const timeoutMs = Math.min(
    state.options.drainTimeoutMs ?? DEFAULT_DRAIN_WAIT_MS,
    DOWNSTREAM_FLUSH_TIMEOUT_MS,
  );
  const flushTimer = setTimeout(() => {
    _onDownstreamFlushTimeout(options, finishWait);
  }, timeoutMs);
  flushTimer.unref();
  flags.onDownstreamSettled = checkSettled;
  response.once("finish", checkSettled);
}
