import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { validateChatPayload } from "../chatValidation.ts";
import type {
  ActiveChatState,
  FinishChatSummary,
  PinnedLocalUpstream,
  RelayState,
  RelayWritableResponse,
} from "../relayTypes.ts";
import { parseStrictUniqueJson } from "../strictJson.ts";
import { readBoundedRequestBody, sendJsonError } from "../upstream.ts";
import { bindDownstreamLifecycle } from "./bindDownstreamLifecycle.ts";
import { createDoneSentinelTracker } from "./createDoneSentinelTracker.ts";
import {
  endDownstreamOnUpstreamEof,
  writeDownstreamChunk,
  writeDownstreamHead,
} from "./downstreamWriteHelpers.ts";
import type { AttachUpstreamHandlersOptions } from "./downstreamWriteHelpers.ts";
import {
  claimSerialChatSlot,
  createActiveChatState,
  createChatSettlement,
} from "./serialChatSlotHelpers.ts";

const MAX_CHAT_BODY_BYTES = 16 * 1024 * 1024;

type AttachUpstreamStreamOptions = AttachUpstreamHandlersOptions & {
  chat: ActiveChatState;
};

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
    endDownstreamOnUpstreamEof(options, publishCleanEnd);
  });
  options.upstreamRes.on("error", onFailure);
  options.upstreamRes.on("close", onFailure);
}

/** Attaches upstream chunk and completion handlers with backpressure. */
function _attachUpstreamStream(
  options: Readonly<AttachUpstreamStreamOptions>,
): void {
  const { state, chat, upstreamRes, response, lifecycle } = options;
  const doneTracker = createDoneSentinelTracker();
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
    writeDownstreamChunk({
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
  response: RelayWritableResponse,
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

/** Pipes one upstream chat response to `observe` and (until cut) downstream. */
function _pipeChatResponse(
  state: RelayState,
  upstreamRes: IncomingMessage,
  response: RelayWritableResponse,
  chat: ActiveChatState,
  onFinished: (summary: Readonly<FinishChatSummary>) => void,
): void {
  const status = upstreamRes.statusCode ?? 502;
  if (status >= 300 && status < 400) {
    _rejectUpstreamRedirect(upstreamRes, response, onFinished);
    return;
  }
  const lifecycle = bindDownstreamLifecycle({
    state,
    upstreamRes,
    response,
    chat,
  });
  if (lifecycle.isDownstreamOpen()) {
    writeDownstreamHead({ upstreamRes, response, status });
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

/** Forwards verified chat bytes to the pinned upstream and tracks drain. */
function _forwardChatRequest(
  state: RelayState,
  requestOrdinal: number,
  rawBody: Buffer,
  response: RelayWritableResponse,
): void {
  const { donePromise, finish } = createChatSettlement(state, requestOrdinal);
  const upstreamReq = _openUpstreamChatRequest(
    state.pinned,
    rawBody.byteLength,
  );
  const chat = createActiveChatState({
    requestOrdinal,
    upstreamReq,
    responseSocket: response.socket ?? undefined,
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
  request: Readable,
  response: RelayWritableResponse,
): Promise<void> {
  const claimed = await claimSerialChatSlot(state, response);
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
