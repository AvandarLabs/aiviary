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
const DEFAULT_DRAIN_WAIT_MS = 600_000;

type AttachUpstreamHandlersOptions = {
  state: RelayState;
  statusCode: number;
  upstreamRes: IncomingMessage;
  response: ServerResponse;
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
  onDrain: () => void;
  onFinished: (summary: Readonly<FinishChatSummary>) => void;
};

type AttachUpstreamStreamOptions = AttachUpstreamHandlersOptions & {
  chat: ActiveChatState;
};

type DoneSentinelTracker = {
  feed: (chunk: Uint8Array) => boolean;
};

/** Processes one completed SSE line for bounded `[DONE]` detection. */
function _consumeSseSentinelLine(
  scan: {
    sawDone: boolean;
    currentLine: string;
    currentLineTooLong: boolean;
    eventDataMatchesDone: boolean;
    eventHasOtherData: boolean;
  },
  rawLine: string,
): void {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (!scan.currentLineTooLong && line === "") {
    if (scan.eventDataMatchesDone && !scan.eventHasOtherData) {
      scan.sawDone = true;
    }
    scan.eventDataMatchesDone = false;
    scan.eventHasOtherData = false;
    return;
  }
  const effectiveLine = scan.currentLineTooLong ? scan.currentLine : line;
  if (effectiveLine.startsWith("data:")) {
    const rest = effectiveLine.slice(5);
    const payload = rest.startsWith(" ") ? rest.slice(1) : rest;
    if (
      !scan.currentLineTooLong &&
      !scan.eventDataMatchesDone &&
      !scan.eventHasOtherData &&
      payload.trim() === "[DONE]"
    ) {
      scan.eventDataMatchesDone = true;
    } else {
      scan.eventHasOtherData = true;
    }
  }
}

/** Creates an O(1)-memory SSE tracker detecting terminal `data: [DONE]`. */
function _createDoneSentinelTracker(): DoneSentinelTracker {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const scan = {
    sawDone: false,
    currentLine: "",
    currentLineTooLong: false,
    eventDataMatchesDone: false,
    eventHasOtherData: false,
  };
  const appendSegment = (segment: string): void => {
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
  };
  return {
    feed: (chunk) => {
      if (scan.sawDone) {
        return true;
      }
      const text = decoder.decode(chunk, { stream: true });
      let cursor = 0;
      while (cursor < text.length && !scan.sawDone) {
        const newlineIndex = text.indexOf("\n", cursor);
        if (newlineIndex === -1) {
          appendSegment(text.slice(cursor));
          break;
        }
        appendSegment(text.slice(cursor, newlineIndex));
        _consumeSseSentinelLine(scan, scan.currentLine);
        scan.currentLine = "";
        scan.currentLineTooLong = false;
        cursor = newlineIndex + 1;
      }
      return scan.sawDone;
    },
  };
}

type CreateActiveChatOptions = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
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

/** Attaches upstream `end`, `error`, and `close` handlers for one stream. */
function _attachUpstreamEndHandlers(
  options: Readonly<AttachUpstreamHandlersOptions>,
): void {
  let ended = false;
  const onFailure = (): void => {
    if (ended) {
      return;
    }
    options.response.off("drain", options.onDrain);
    if (options.isDownstreamOpen() && !options.response.destroyed) {
      options.response.destroy();
    }
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: options.wasInterrupted(),
      endedCleanly: false,
      drainTimedOut: false,
      error: true,
    });
  };
  options.upstreamRes.on("end", () => {
    ended = true;
    options.upstreamRes.off("close", onFailure);
    options.upstreamRes.off("error", onFailure);
    options.response.off("drain", options.onDrain);
    if (
      options.isDownstreamOpen() &&
      !options.state.deliveryCut &&
      !options.response.destroyed
    ) {
      options.response.end();
    }
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: options.wasInterrupted(),
      endedCleanly: true,
      drainTimedOut: false,
      error: false,
    });
  });
  options.upstreamRes.on("error", onFailure);
  options.upstreamRes.on("close", onFailure);
}

/** Attaches upstream chunk and completion handlers with backpressure. */
function _attachUpstreamStream(
  options: Readonly<AttachUpstreamStreamOptions>,
): void {
  const { state, chat, upstreamRes, response, isDownstreamOpen, onDrain } =
    options;
  const doneTracker = _createDoneSentinelTracker();
  upstreamRes.on("data", (chunk: Buffer) => {
    const delivered =
      isDownstreamOpen() && !state.deliveryCut && !response.destroyed;
    state.options.observe(chunk);
    state.options.onRequestBytes?.({
      requestOrdinal: chat.requestOrdinal,
      chunk,
      delivered,
    });
    if (delivered) {
      const wroteImmediately = response.write(chunk);
      if (!response.destroyed && doneTracker.feed(chunk)) {
        chat.doneSentinelDelivered = true;
      }
      if (!wroteImmediately) {
        upstreamRes.pause();
        response.once("drain", onDrain);
      }
    }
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
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
};

/** Binds downstream close/error/cut listeners and backpressure helpers. */
function _bindDownstreamLifecycle(
  state: RelayState,
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  chat: ActiveChatState,
): DownstreamLifecycle {
  let downstreamOpen = !state.deliveryCut && !response.destroyed;
  let interrupted = state.deliveryCut || response.destroyed;
  const onDrain = (): void => {
    if (!upstreamRes.destroyed) {
      upstreamRes.resume();
    }
  };
  const detach = (markInterrupted: boolean): void => {
    interrupted = interrupted || markInterrupted;
    downstreamOpen = false;
    response.off("drain", onDrain);
    onDrain();
  };
  const onClientClose = (): void => {
    detach(!response.writableEnded && !chat.doneSentinelDelivered);
  };
  chat.onCut = () => {
    const cutBeforeClientFinished =
      downstreamOpen || !chat.doneSentinelDelivered;
    detach(!response.writableEnded && cutBeforeClientFinished);
  };
  response.once("close", onClientClose);
  response.once("error", onClientClose);
  return {
    onDrain,
    isDownstreamOpen: () => {
      return downstreamOpen;
    },
    wasInterrupted: () => {
      return interrupted;
    },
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
    isDownstreamOpen: lifecycle.isDownstreamOpen,
    wasInterrupted: lifecycle.wasInterrupted,
    onDrain: lifecycle.onDrain,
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
    donePromise: options.donePromise,
    doneSentinelDelivered: false,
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
    _completeChatSlot(state, requestOrdinal, summary);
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

/** Awaits a finishing post-`[DONE]` upstream EOF, aborting on cut or close. */
async function _awaitFinishingChat(
  state: RelayState,
  activeDonePromise: Promise<void>,
  response: ServerResponse,
): Promise<void> {
  const waitMs = Math.min(
    state.options.drainTimeoutMs ?? DEFAULT_DRAIN_WAIT_MS,
    POST_DONE_WAIT_CAP_MS,
  );
  let timer: NodeJS.Timeout | undefined;
  let onCut: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  try {
    await new Promise<void>((resolveWait) => {
      const finishWait = (): void => {
        resolveWait();
      };
      onCut = finishWait;
      onClose = finishWait;
      state.onDeliveryCutListeners.add(finishWait);
      response.once("close", finishWait);
      timer = setTimeout(finishWait, waitMs);
      timer.unref();
      void activeDonePromise.finally(finishWait);
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onCut !== undefined) {
      state.onDeliveryCutListeners.delete(onCut);
    }
    if (onClose !== undefined) {
      response.off("close", onClose);
    }
  }
}

/** Claims the serial chat slot, waiting only for a post-`[DONE]` EOF drain. */
async function _claimSerialChatSlot(
  state: RelayState,
  response: ServerResponse,
): Promise<boolean> {
  if (
    !state.awaitingPostDoneDrain &&
    !state.chatClaimed &&
    state.activeChat === undefined
  ) {
    state.chatClaimed = true;
    return true;
  }
  const active = state.activeChat;
  if (
    state.awaitingPostDoneDrain ||
    active === undefined ||
    !active.doneSentinelDelivered ||
    state.deliveryCut ||
    state.closed
  ) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return false;
  }
  state.awaitingPostDoneDrain = true;
  try {
    await _awaitFinishingChat(state, active.donePromise, response);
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
  } finally {
    state.awaitingPostDoneDrain = false;
  }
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
