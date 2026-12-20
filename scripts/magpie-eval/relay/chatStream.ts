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
  requestOrdinal: number;
};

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
  const {
    state,
    requestOrdinal,
    upstreamRes,
    response,
    isDownstreamOpen,
    onDrain,
  } = options;
  upstreamRes.on("data", (chunk: Buffer) => {
    const delivered =
      isDownstreamOpen() && !state.deliveryCut && !response.destroyed;
    state.options.observe(chunk);
    state.options.onRequestBytes?.({ requestOrdinal, chunk, delivered });
    if (delivered && !response.write(chunk)) {
      upstreamRes.pause();
      response.once("drain", onDrain);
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

/** Binds downstream close/error/cut listeners and backpressure helpers. */
function _bindDownstreamLifecycle(
  state: RelayState,
  upstreamRes: IncomingMessage,
  response: ServerResponse,
  chat: ActiveChatState,
): {
  onDrain: () => void;
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
} {
  let downstreamOpen = !state.deliveryCut && !response.destroyed;
  let interrupted = state.deliveryCut || response.destroyed;
  const onDrain = (): void => {
    if (!upstreamRes.destroyed) {
      upstreamRes.resume();
    }
  };
  const detachDownstream = (): void => {
    if (!response.writableEnded) {
      interrupted = true;
    }
    downstreamOpen = false;
    response.off("drain", onDrain);
    if (!upstreamRes.destroyed) {
      upstreamRes.resume();
    }
  };
  chat.onCut = detachDownstream;
  response.once("close", detachDownstream);
  response.once("error", detachDownstream);
  return {
    onDrain,
    isDownstreamOpen: () => {
      return downstreamOpen;
    },
    wasInterrupted: () => {
      return interrupted || state.deliveryCut;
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
    requestOrdinal: chat.requestOrdinal,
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

/** Validates and dispatches `POST /v1/chat/completions` serially. */
export async function handleChatRequest(
  state: RelayState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (state.chatClaimed || state.activeChat !== undefined) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return;
  }
  state.chatClaimed = true;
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
