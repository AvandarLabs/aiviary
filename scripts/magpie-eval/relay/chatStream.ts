import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import { validateChatPayload } from "./chatValidation.ts";
import type {
  ActiveChatState,
  FinishChatSummary,
  PinnedLocalUpstream,
  RelayState,
} from "./relayTypes.ts";
import { parseStrictUniqueJson } from "./strictJson.ts";
import { readBoundedRequestBody, sendJsonError } from "./upstream.ts";

const MAX_CHAT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SSE_LINE_SCAN_CHARS = 64;
const POST_DONE_WAIT_CAP_MS = 5_000;
const DOWNSTREAM_FLUSH_TIMEOUT_MS = 5_000;
const DEFAULT_DRAIN_WAIT_MS = 600_000;
const CUT_WAITER_FLUSH_GRACE_MS = 500;

type AttachUpstreamHandlersOptions = {
  state: RelayState;
  statusCode: number;
  upstreamRes: IncomingMessage;
  response: ServerResponse;
  lifecycle: DownstreamLifecycle;
  onFinished: (summary: Readonly<FinishChatSummary>) => void;
};

type AttachUpstreamStreamOptions = AttachUpstreamHandlersOptions & {
  chat: ActiveChatState;
};

type DoneSentinelTracker = {
  feed: (chunk: Uint8Array) => boolean;
};

type SseSentinelScan = {
  sawDone: boolean;
  skipLeadingLf: boolean;
  currentLine: string;
  currentLineTooLong: boolean;
  eventDataMatchesDone: boolean;
  eventHasOtherData: boolean;
};

/** Appends `segment` to the bounded SSE line buffer (`<= 64` chars). */
function _appendSentinelSegment(scan: SseSentinelScan, segment: string): void {
  if (scan.currentLineTooLong || segment.length === 0) {
    return;
  }
  const combined = scan.currentLine + segment;
  if (combined.length > MAX_SSE_LINE_SCAN_CHARS) {
    scan.currentLine = combined.slice(0, 8);
    scan.currentLineTooLong = true;
    return;
  }
  scan.currentLine = combined;
}

/** Processes one completed SSE line matching OpenAI 7.59.0 `SSEDecoder`. */
function _consumeSseSentinelLine(scan: SseSentinelScan): void {
  const line = scan.currentLine.startsWith("\uFEFF")
    ? scan.currentLine.slice(1)
    : scan.currentLine;
  if (!scan.currentLineTooLong && line === "") {
    if (scan.eventDataMatchesDone && !scan.eventHasOtherData) {
      scan.sawDone = true;
    }
    scan.eventDataMatchesDone = false;
    scan.eventHasOtherData = false;
    return;
  }
  if (line.startsWith(":")) {
    return;
  }
  const isBareData = !scan.currentLineTooLong && line === "data";
  if (!isBareData && !line.startsWith("data:")) {
    return;
  }
  const rest = isBareData ? "" : line.slice(5);
  const payload = rest.startsWith(" ") ? rest.slice(1) : rest;
  if (
    !scan.currentLineTooLong &&
    !scan.eventDataMatchesDone &&
    !scan.eventHasOtherData &&
    payload === "[DONE]"
  ) {
    scan.eventDataMatchesDone = true;
    return;
  }
  scan.eventHasOtherData = true;
}

/** Finds the next `\r` or `\n` index at or after `from` in one linear scan. */
function _findNextLineTerminator(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0a || code === 0x0d) {
      return index;
    }
  }
  return -1;
}

/** Advances `scan` across `text`, honoring LF, bare CR, and split CRLF. */
function _feedSseSentinelText(scan: SseSentinelScan, text: string): void {
  if (text.length === 0 || scan.sawDone) {
    return;
  }
  let cursor = 0;
  if (scan.skipLeadingLf) {
    scan.skipLeadingLf = false;
    if (text[0] === "\n") {
      cursor = 1;
    }
  }
  while (cursor < text.length && !scan.sawDone) {
    const termIndex = _findNextLineTerminator(text, cursor);
    if (termIndex === -1) {
      _appendSentinelSegment(scan, text.slice(cursor));
      break;
    }
    _appendSentinelSegment(scan, text.slice(cursor, termIndex));
    _consumeSseSentinelLine(scan);
    scan.currentLine = "";
    scan.currentLineTooLong = false;
    if (text[termIndex] === "\r") {
      if (termIndex + 1 < text.length && text[termIndex + 1] === "\n") {
        cursor = termIndex + 2;
      } else {
        scan.skipLeadingLf = termIndex + 1 === text.length;
        cursor = termIndex + 1;
      }
    } else {
      cursor = termIndex + 1;
    }
  }
}

/** Creates an O(1)-memory SSE tracker detecting terminal `data: [DONE]`. */
function _createDoneSentinelTracker(): DoneSentinelTracker {
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const scan: SseSentinelScan = {
    sawDone: false,
    skipLeadingLf: false,
    currentLine: "",
    currentLineTooLong: false,
    eventDataMatchesDone: false,
    eventHasOtherData: false,
  };
  return {
    feed: (chunk) => {
      if (scan.sawDone) {
        return true;
      }
      _feedSseSentinelText(scan, decoder.decode(chunk, { stream: true }));
      return scan.sawDone;
    },
  };
}

type CreateActiveChatOptions = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
  responseSocket: ServerResponse["socket"];
  donePromise: Promise<void>;
  finish: (summary: Readonly<FinishChatSummary>) => void;
};

/** Writes response status and safe content-type header when open. */
function _writeDownstreamHead(
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  status: number,
): void {
  const contentType = upstreamRes.headers["content-type"];
  const headers: Record<string, string> = {};
  if (typeof contentType === "string") {
    headers["content-type"] = contentType;
  }
  response.writeHead(status, headers);
}

/** Finalizes downstream response on clean upstream EOF and awaits flush. */
function _endDownstreamOnUpstreamEof(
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

/** Attaches upstream `end`, `error`, and `close` handlers for one stream. */
function _attachUpstreamEndHandlers(
  options: Readonly<AttachUpstreamHandlersOptions>,
): void {
  const { lifecycle } = options;
  let ended = false;
  const publishCleanEnd = (): void => {
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: lifecycle.wasInterrupted(),
      endedCleanly: true,
      drainTimedOut: false,
      error: lifecycle.hadDownstreamError(),
    });
  };
  const onFailure = (): void => {
    if (ended) {
      return;
    }
    options.response.off("drain", lifecycle.onDrain);
    if (lifecycle.isDownstreamOpen() && !options.response.destroyed) {
      options.response.destroy();
    }
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: lifecycle.wasInterrupted(),
      endedCleanly: false,
      drainTimedOut: false,
      error: true,
    });
  };
  options.upstreamRes.on("end", () => {
    ended = true;
    options.upstreamRes.off("close", onFailure);
    options.upstreamRes.off("error", onFailure);
    options.response.off("drain", lifecycle.onDrain);
    _endDownstreamOnUpstreamEof(options, publishCleanEnd);
  });
  options.upstreamRes.on("error", onFailure);
  options.upstreamRes.on("close", onFailure);
}

type WriteDownstreamChunkOptions = {
  chunk: Buffer;
  becameDone: boolean;
  afterSentinel: boolean;
  upstreamRes: IncomingMessage;
  response: ServerResponse;
  lifecycle: DownstreamLifecycle;
};

/** Applies backpressure pause and terminal delivery state after `write()`. */
function _finalizeDownstreamWriteResult(options: {
  becameDone: boolean;
  wroteImmediately: boolean;
  callbackOkBeforeReturn: boolean;
  upstreamRes: IncomingMessage;
  response: ServerResponse;
  lifecycle: DownstreamLifecycle;
}): void {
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

/** Writes one chunk downstream, requiring flush/callback before `[DONE]`. */
function _writeDownstreamChunk(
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

/** Attaches upstream chunk and completion handlers with backpressure. */
function _attachUpstreamStream(
  options: Readonly<AttachUpstreamStreamOptions>,
): void {
  const { state, chat, upstreamRes, response, lifecycle } = options;
  const doneTracker = _createDoneSentinelTracker();
  let sawDoneEvent = false;
  upstreamRes.on("data", (chunk: Buffer) => {
    const delivered =
      lifecycle.isDownstreamOpen() && !state.deliveryCut && !response.destroyed;
    state.options.observe(chunk);
    state.options.onRequestBytes?.({
      requestOrdinal: chat.requestOrdinal,
      chunk,
      delivered,
    });
    if (!delivered) {
      return;
    }
    const afterSentinel = sawDoneEvent;
    const becameDone = !sawDoneEvent && doneTracker.feed(chunk);
    if (becameDone) {
      sawDoneEvent = true;
    }
    _writeDownstreamChunk({
      chunk,
      becameDone,
      afterSentinel,
      upstreamRes,
      response,
      lifecycle,
    });
  });
  _attachUpstreamEndHandlers(options);
}

/** Rejects a 3xx upstream redirect response without following it. */
function _rejectUpstreamRedirect(
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  onFinished: (summary: Readonly<FinishChatSummary>) => void,
): void {
  upstreamRes.destroy();
  sendJsonError(response, 502, "upstream_redirect_denied");
  onFinished({
    statusCode: 502,
    interrupted: false,
    endedCleanly: false,
    drainTimedOut: false,
    error: true,
  });
}

type DownstreamLifecycle = {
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

type DownstreamFlags = {
  downstreamOpen: boolean;
  interrupted: boolean;
  downstreamErrored: boolean;
  terminalPendingDrain: boolean;
  pendingWrites: number;
  pendingPostSentinelWrites: number;
  upstreamEnded: boolean;
  onDownstreamSettled: (() => void) | undefined;
};

/** Marks `[DONE]` delivered only when downstream is still clean and open. */
function _markTerminalDeliveredIfOpen(
  state: RelayState,
  response: ServerResponse,
  chat: ActiveChatState,
  flags: DownstreamFlags,
): void {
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

/** Checks whether pending downstream writes and `response.end()` have settled. */
function _isDownstreamEndSettled(
  state: Readonly<RelayState>,
  response: ServerResponse,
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

type AwaitDownstreamEndOptions = {
  state: RelayState;
  response: ServerResponse;
  chat: ActiveChatState;
  flags: DownstreamFlags;
  detach: (markInterrupted: boolean) => void;
  recordDownstreamError: () => void;
  onReady: () => void;
};

/** Classifies response destruction before close with unconfirmed writes at EOF. */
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

/** Waits for pending downstream writes/finish with bounded close handling. */
function _awaitDownstreamEnd(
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

/** Decrements pending write counters once a downstream write callback settles. */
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

type CreateDownstreamLifecycleOptions = {
  flags: DownstreamFlags;
  onDrain: () => void;
  onDownstreamError: () => void;
  markTerminalDelivered: () => void;
  awaitDownstreamEnd: (onReady: () => void) => void;
};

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
  response: ServerResponse,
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
  state: Readonly<RelayState>,
  chat: ActiveChatState,
  flags: DownstreamFlags,
  detach: (markInterrupted: boolean) => void,
): void {
  if (state.deliveryCut || flags.downstreamErrored) {
    return;
  }
  flags.downstreamErrored = true;
  chat.doneSentinelDelivered = false;
  detach(true);
}

/** Detaches downstream delivery and resumes upstream so drain can finish. */
function _detachDownstream(
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  flags: DownstreamFlags,
  onDrain: () => void,
  markInterrupted: boolean,
): void {
  flags.interrupted = flags.interrupted || markInterrupted;
  flags.downstreamOpen = false;
  flags.terminalPendingDrain = false;
  response.off("drain", onDrain);
  _resumeIfOpen(upstreamRes);
}

/** Creates idempotent error recording and notification callbacks. */
function _createDownstreamErrorHandlers(
  state: Readonly<RelayState>,
  chat: ActiveChatState,
  flags: DownstreamFlags,
  detach: (markInterrupted: boolean) => void,
): {
  recordDownstreamError: () => void;
  onDownstreamError: () => void;
} {
  const recordDownstreamError = (): void => {
    _recordDownstreamErrorOnce(state, chat, flags, detach);
  };
  const onDownstreamError = (): void => {
    if (!state.deliveryCut) {
      recordDownstreamError();
      flags.onDownstreamSettled?.();
    }
  };
  return { recordDownstreamError, onDownstreamError };
}

/** Binds downstream close/error/cut listeners and backpressure helpers. */
function _bindDownstreamLifecycle(
  state: RelayState,
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  chat: ActiveChatState,
): DownstreamLifecycle {
  const flags = _createInitialDownstreamFlags(state, response);
  const markTerminalDelivered = (): void => {
    _markTerminalDeliveredIfOpen(state, response, chat, flags);
  };
  const onDrain = (): void => {
    if (flags.terminalPendingDrain) {
      markTerminalDelivered();
    }
    _resumeIfOpen(upstreamRes);
  };
  const detach = (markInterrupted: boolean): void => {
    _detachDownstream(upstreamRes, response, flags, onDrain, markInterrupted);
  };
  const { recordDownstreamError, onDownstreamError } =
    _createDownstreamErrorHandlers(state, chat, flags, detach);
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
      _awaitDownstreamEnd({ ...common, onReady });
    },
  });
}

type RegisterDownstreamHandlersOptions = {
  state: RelayState;
  response: ServerResponse;
  chat: ActiveChatState;
  flags: DownstreamFlags;
  detach: (markInterrupted: boolean) => void;
  recordDownstreamError: () => void;
  onDownstreamError: () => void;
};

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

/** Pipes one upstream chat response to `observe` and (until cut) downstream. */
function _pipeChatResponse(
  state: RelayState,
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  chat: ActiveChatState,
  onFinished: (summary: Readonly<FinishChatSummary>) => void,
): void {
  const status = upstreamRes.statusCode ?? 502;
  if (status >= 300 && status < 400) {
    _rejectUpstreamRedirect(upstreamRes, response, onFinished);
    return;
  }
  const lifecycle = _bindDownstreamLifecycle(
    state,
    upstreamRes,
    response,
    chat,
  );
  if (lifecycle.isDownstreamOpen()) {
    _writeDownstreamHead(upstreamRes, response, status);
  }
  _attachUpstreamStream({
    state,
    chat,
    statusCode: status,
    upstreamRes,
    response,
    lifecycle,
    onFinished,
  });
}

/** Opens the pinned upstream HTTP POST for one validated chat request. */
function _openUpstreamChatRequest(
  pinned: Readonly<PinnedLocalUpstream>,
  bodyByteLength: number,
): ClientRequest {
  return httpRequest({
    host: pinned.address,
    port: pinned.port,
    family: pinned.family,
    method: "POST",
    path: "/v1/chat/completions",
    agent: false,
    headers: {
      host: pinned.hostHeader,
      "content-type": "application/json",
      "content-length": String(bodyByteLength),
      accept: "text/event-stream, application/json",
      connection: "close",
    },
  });
}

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

/** Constructs the mutable active-chat tracking record for one call. */
function _createActiveChatState(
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

/** Creates a single-fire chat completion callback and drain promise. */
function _createChatSettlement(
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

/** Forwards verified chat bytes to the pinned upstream and tracks drain. */
function _forwardChatRequest(
  state: RelayState,
  requestOrdinal: number,
  rawBody: Buffer,
  response: ServerResponse,
): void {
  const { donePromise, finish } = _createChatSettlement(state, requestOrdinal);
  const upstreamReq = _openUpstreamChatRequest(
    state.pinned,
    rawBody.byteLength,
  );
  const chat = _createActiveChatState({
    requestOrdinal,
    upstreamReq,
    responseSocket: response.socket ?? null,
    donePromise,
    finish,
  });
  state.activeChat = chat;
  upstreamReq.on("response", (upstreamRes) => {
    chat.upstreamRes = upstreamRes;
    _pipeChatResponse(state, upstreamRes, response, chat, finish);
  });
  upstreamReq.on("error", () => {
    sendJsonError(response, 502, "upstream_chat_error");
    finish({
      statusCode: 502,
      interrupted: state.deliveryCut,
      endedCleanly: false,
      drainTimedOut: false,
      error: true,
    });
  });
  upstreamReq.end(rawBody);
}

/** Validates raw chat bytes and notifies `begin` / `onRequestStart`. */
function _acceptChatRequest(state: RelayState, rawBody: Buffer): number {
  const parsed = parseStrictUniqueJson(rawBody);
  const isInitial = state.completedChatCount === 0;
  validateChatPayload(state, parsed, isInitial);
  const requestOrdinal = state.nextRequestOrdinal + 1;
  state.nextRequestOrdinal = requestOrdinal;
  state.options.begin(rawBody);
  state.options.onRequestStart?.({
    requestOrdinal,
    body: rawBody,
    isInitial,
  });
  return requestOrdinal;
}

/** Sends HTTP 503 for a cut post-`[DONE]` waiter and bounds socket close. */
function _sendCut503AndGuardClose(response: ServerResponse): void {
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
  response: ServerResponse,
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

/** Claims the serial chat slot, waiting only for a post-`[DONE]` EOF drain. */
async function _claimSerialChatSlot(
  state: RelayState,
  response: ServerResponse,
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

/** Validates and dispatches `POST /v1/chat/completions` serially. */
export async function handleChatRequest(
  state: RelayState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const claimed = await _claimSerialChatSlot(state, response);
  if (!claimed) {
    return;
  }
  let forwarded = false;
  try {
    let rawBody: Buffer;
    try {
      rawBody = await readBoundedRequestBody(request, MAX_CHAT_BODY_BYTES);
    } catch {
      sendJsonError(response, 413, "body_too_large");
      return;
    }
    if (state.deliveryCut || state.closed) {
      sendJsonError(response, 503, "relay_cut");
      return;
    }
    let requestOrdinal = 0;
    try {
      requestOrdinal = _acceptChatRequest(state, rawBody);
    } catch {
      sendJsonError(response, 400, "invalid_chat_request");
      return;
    }
    forwarded = true;
    _forwardChatRequest(state, requestOrdinal, rawBody, response);
  } finally {
    if (!forwarded) {
      state.chatClaimed = false;
    }
  }
}
