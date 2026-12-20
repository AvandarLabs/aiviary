import type { Dispatcher } from "undici";
import { z } from "zod";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type { InputAccounting } from "../inputIntegrity/inputIntegrity.ts";
import type {
  ChildSession,
  CompleteAttemptOptions,
  SessionCheckOutcome,
  SessionFailure,
  SessionStateSnapshot,
} from "../session/session.ts";

/** Exact prescribed local chat completions endpoint for Magpie. */
export const CHAT_COMPLETIONS_URL =
  `${MAGPIE_MODEL.baseUrl}/chat/completions` as const;

const TRANSPORT_RECORD_SYMBOL = Symbol.for(
  "avandar.magpie.chatTransport.record.v1",
);
const LOOPBACK_OLLAMA_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "0.0.0.0",
]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const MAX_SSE_DONE_LINE_LENGTH = 16;
const SSE_LINE_SPLIT_PATTERN = /\r\n|\n|\r/;
const CHAT_PAYLOAD_SCHEMA = z.looseObject({
  model: z.string(),
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
});

/** Result returned by `checkModel` to confirm or reject the active lock. */
export type ChatModelCheckResult =
  | boolean
  | Readonly<{
      ok: boolean;
      baseUrl?: string;
      reason?: string;
    }>;

/** Narrow child-session contract consumed by `installChatTransport`. */
export type ChatTransportSession = Pick<
  ChildSession,
  | "signal"
  | "isCurrent"
  | "getFailure"
  | "beforeAttempt"
  | "complete"
  | "cancelAttempt"
  | "fail"
> & {
  getSnapshot: () => Pick<SessionStateSnapshot, "isGenerating">;
};

/** Narrow accounting contract consumed by `installChatTransport`. */
export type ChatTransportAccounting = Pick<
  InputAccounting,
  "begin" | "resetAttempt"
>;

/** Dependencies for installing Magpie's guarded provider chat transport. */
export type InstallChatTransportOptions = {
  /** Active child session coordinator gating physical provider sends. */
  session: Readonly<ChatTransportSession>;
  /** Per-request input integrity tracker aligned and reset per attempt. */
  accounting: Readonly<ChatTransportAccounting>;
  /** Private direct Undici dispatcher bypassing environment proxies. */
  dispatcher: Dispatcher;
  /** Returns true while the owning child session remains current. */
  isCurrent: () => boolean;
  /** Verifies the locked model and provider endpoint before each send. */
  checkModel: () => ChatModelCheckResult;
  /** Optional predicate identifying normal hook-prepared assistant turns. */
  isPreparedTurn?: () => boolean;
};

/** Re-exported session types referenced by transport callers and tests. */
export type { CompleteAttemptOptions, SessionCheckOutcome, SessionFailure };

type FetchInput = Parameters<typeof fetch>[0];

type DispatcherFetchInit = RequestInit & {
  dispatcher?: Dispatcher;
};

type NormalizedModelCheck = {
  ok: boolean;
  baseUrl: string | undefined;
  reason: string | undefined;
};

type TransportRecord = {
  baseFetch: typeof fetch;
  markSuperseded: () => void;
};

type TaggedFetch = typeof fetch & {
  [TRANSPORT_RECORD_SYMBOL]?: TransportRecord;
};

type TransportState = {
  options: Readonly<InstallChatTransportOptions>;
  baseFetch: typeof fetch;
  isDisposed: boolean;
  pendingAuxiliaryTokens: Set<object>;
  reservedAuxiliaryTokens: Set<object>;
  auxiliaryOwnsReservation: boolean;
};

type SseDoneTracker = {
  decoder: TextDecoder;
  lineBuffer: string;
  isLineOverflow: boolean;
  pendingCr: boolean;
  eventState: "empty" | "done" | "other";
  sawDone: boolean;
};

type ParsedChatPayload = {
  messages: unknown[];
  tools: unknown[] | undefined;
};

type PayloadValidationResult =
  | { ok: true; payload: ParsedChatPayload }
  | { ok: false; code: string; message: string };

type LatchFailureOptions = {
  state: Readonly<TransportState>;
  code: string;
  message: string;
  fix: string;
};

type ValidateRequestOptions = {
  state: Readonly<TransportState>;
  input: FetchInput;
  init: RequestInit | undefined;
  rawUrl: string;
  parsedUrl: URL | undefined;
  callerSignal: AbortSignal | undefined;
  precheckedModel: NormalizedModelCheck | undefined;
};

type ReadChatBodyOptions = {
  state: Readonly<TransportState>;
  input: FetchInput;
  init: RequestInit | undefined;
  callerSignal: AbortSignal | undefined;
};

type SendAttemptOptions = {
  state: TransportState;
  input: FetchInput;
  init: RequestInit | undefined;
  callerSignal: AbortSignal | undefined;
  isNormalTurn: boolean;
};

type AuxiliaryStreamOptions = {
  state: TransportState;
  response: Response;
  token: object;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

type ForwardErrorOptions = {
  state: TransportState;
  error: unknown;
  callerSignal: AbortSignal | undefined;
  auxiliaryToken: object | undefined;
};

type PostResponseOptions = {
  state: TransportState;
  response: Response;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  auxiliaryToken: object | undefined;
};

/** Returns true when `input` is a Fetch `Request`-like object. */
function _isRequestLike(input: FetchInput): input is Request {
  if (typeof input !== "object" || input === null || input instanceof URL) {
    return false;
  }
  const candidate = input as Partial<Request>;
  return (
    typeof candidate.url === "string" && typeof candidate.clone === "function"
  );
}

/** Extracts the raw target URL string from string, URL, or Request input. */
function _extractRawUrl(input: FetchInput): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/** Parses `rawUrl` as an absolute URL or returns `undefined`. */
function _tryParseUrl(rawUrl: string): URL | undefined {
  try {
    return new URL(rawUrl);
  } catch {
    return undefined;
  }
}

/** Extracts the normalized uppercase HTTP method from `(input, init)`. */
function _extractMethod(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): string {
  const rawMethod =
    options.init?.method ??
    (_isRequestLike(options.input) ? options.input.method : "GET");
  return rawMethod.toUpperCase();
}

/** Extracts the caller's `AbortSignal` from `init` or `Request`. */
function _extractCallerSignal(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): AbortSignal | undefined {
  if (options.init?.signal === null) {
    return undefined;
  }
  if (options.init?.signal !== undefined) {
    return options.init.signal;
  }
  return _isRequestLike(options.input) ? options.input.signal : undefined;
}

/** Normalizes an abort reason into an `Error` instance for propagation. */
function _toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("Magpie chat request aborted.", { cause: reason });
  error.name = "AbortError";
  return error;
}

/** Returns true when a thrown fetch error represents a denied redirect. */
function _isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.message.toLowerCase().includes("redirect")) {
    return true;
  }
  return (
    error.cause instanceof Error &&
    error.cause.message.toLowerCase().includes("redirect")
  );
}

/** Returns true when a Response is a redirect or opaque redirect. */
function _isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

/** Cancels an unread response body stream, ignoring secondary errors. */
async function _cancelResponseBody(response: Response): Promise<void> {
  try {
    if (response.body !== null && !response.bodyUsed) {
      await response.body.cancel();
    }
  } catch {
    // Ignore cleanup errors on already-closed or aborted streams.
  }
}

/** Normalizes `ChatModelCheckResult` into a structured object. */
function _normalizeModelCheck(
  result: ChatModelCheckResult,
): NormalizedModelCheck {
  if (typeof result === "boolean") {
    return { ok: result, baseUrl: undefined, reason: undefined };
  }
  return {
    ok: result.ok,
    baseUrl: result.baseUrl,
    reason: result.reason,
  };
}

/** Evaluates `checkModel()` fail-closed if the lock callback throws. */
function _evaluateModelLock(
  checkModel: () => ChatModelCheckResult,
): NormalizedModelCheck {
  try {
    return _normalizeModelCheck(checkModel());
  } catch {
    return {
      ok: false,
      baseUrl: undefined,
      reason: "Model lock verification threw an unexpected error.",
    };
  }
}

/** Returns true when `state` belongs to the active, undisposed session. */
function _isTransportActive(state: Readonly<TransportState>): boolean {
  return (
    !state.isDisposed &&
    state.options.isCurrent() &&
    state.options.session.isCurrent()
  );
}

/** Returns true when `pathname` targets an OpenAI chat completions path. */
function _isChatCompletionsPath(pathname: string): boolean {
  const lowered = pathname.toLowerCase();
  return (
    lowered === "/chat/completions" ||
    lowered.endsWith("/chat/completions") ||
    lowered.endsWith("/chat/completions/")
  );
}

/** Returns true when `rawUrl` targets a provider endpoint by path or port. */
function _isProviderUrlByPath(
  options: Readonly<{ rawUrl: string; parsedUrl: URL | undefined }>,
): boolean {
  if (options.rawUrl === CHAT_COMPLETIONS_URL) {
    return true;
  }
  if (options.parsedUrl === undefined) {
    const stripped = options.rawUrl.split(/[?#]/, 1)[0] ?? "";
    return _isChatCompletionsPath(stripped);
  }
  const { pathname, hostname, port } = options.parsedUrl;
  if (_isChatCompletionsPath(pathname)) {
    return true;
  }
  if (port !== "11434" || !LOOPBACK_OLLAMA_HOSTS.has(hostname.toLowerCase())) {
    return false;
  }
  const loweredPath = pathname.toLowerCase();
  return (
    loweredPath === "/v1" ||
    loweredPath.startsWith("/v1/") ||
    loweredPath === "/api/chat" ||
    loweredPath === "/api/chat/"
  );
}

/** Returns true when `parsedUrl` targets a drifted `ctx.model.baseUrl`. */
function _matchesDriftedBaseUrl(
  options: Readonly<{
    parsedUrl: URL | undefined;
    driftedBaseUrl: string | undefined;
  }>,
): boolean {
  if (options.parsedUrl === undefined || options.driftedBaseUrl === undefined) {
    return false;
  }
  const drifted = _tryParseUrl(options.driftedBaseUrl);
  if (drifted === undefined || options.parsedUrl.origin !== drifted.origin) {
    return false;
  }
  const normalizedPrefix = drifted.pathname.replace(/\/+$/, "");
  if (normalizedPrefix === "") {
    return true;
  }
  return (
    options.parsedUrl.pathname === normalizedPrefix ||
    options.parsedUrl.pathname.startsWith(`${normalizedPrefix}/`)
  );
}

/** Classifies whether `(rawUrl, parsedUrl)` is a guarded provider call. */
function _classifyProviderRequest(
  options: Readonly<{
    state: Readonly<TransportState>;
    rawUrl: string;
    parsedUrl: URL | undefined;
  }>,
): { isProvider: boolean; modelCheck: NormalizedModelCheck | undefined } {
  if (
    _isProviderUrlByPath({
      rawUrl: options.rawUrl,
      parsedUrl: options.parsedUrl,
    })
  ) {
    return { isProvider: true, modelCheck: undefined };
  }
  if (!_isTransportActive(options.state)) {
    return { isProvider: false, modelCheck: undefined };
  }
  const modelCheck = _evaluateModelLock(options.state.options.checkModel);
  const hasDriftedBaseUrl =
    modelCheck.baseUrl !== undefined &&
    modelCheck.baseUrl !== MAGPIE_MODEL.baseUrl;
  if (
    hasDriftedBaseUrl &&
    _matchesDriftedBaseUrl({
      parsedUrl: options.parsedUrl,
      driftedBaseUrl: modelCheck.baseUrl,
    })
  ) {
    return { isProvider: true, modelCheck };
  }
  return { isProvider: false, modelCheck: undefined };
}

/** Latches a sanitized transport failure on the session and throws an Error. */
function _latchAndThrow(options: Readonly<LatchFailureOptions>): never {
  const failure = options.state.options.session.fail({
    available: false,
    code: options.code,
    message: options.message,
    fix: options.fix,
  });
  throw new Error(failure?.message ?? options.message);
}

/** Enforces active ownership, unlatched state, and pre-send cancellation. */
function _assertActiveAndUnlatched(
  options: Readonly<{
    state: Readonly<TransportState>;
    callerSignal: AbortSignal | undefined;
  }>,
): void {
  if (!_isTransportActive(options.state)) {
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  const latched = options.state.options.session.getFailure();
  if (latched !== undefined) {
    throw new Error(latched.message);
  }
  if (options.callerSignal?.aborted) {
    throw _toAbortError(options.callerSignal.reason);
  }
  if (options.state.options.session.signal.aborted) {
    throw _toAbortError(options.state.options.session.signal.reason);
  }
}

/** Validates that the provider target matches `CHAT_COMPLETIONS_URL` only. */
function _describeUrlViolation(
  options: Readonly<{ rawUrl: string; parsedUrl: URL | undefined }>,
): string | undefined {
  const { rawUrl, parsedUrl } = options;
  if (parsedUrl === undefined) {
    return `Magpie blocked a non-absolute provider chat URL; only ${CHAT_COMPLETIONS_URL} is allowed.`;
  }
  if (parsedUrl.username !== "" || parsedUrl.password !== "") {
    return `Magpie blocked a provider chat URL containing credentials; only ${CHAT_COMPLETIONS_URL} is allowed.`;
  }
  if (
    parsedUrl.search !== "" ||
    parsedUrl.hash !== "" ||
    rawUrl.includes("?") ||
    rawUrl.includes("#")
  ) {
    return `Magpie blocked a provider chat URL with query or fragment data; only ${CHAT_COMPLETIONS_URL} is allowed.`;
  }
  if (
    parsedUrl.protocol !== "http:" ||
    parsedUrl.hostname !== "127.0.0.1" ||
    parsedUrl.port !== "11434"
  ) {
    return `Magpie blocked provider endpoint drift; only ${CHAT_COMPLETIONS_URL} is allowed.`;
  }
  if (
    parsedUrl.pathname !== "/v1/chat/completions" ||
    rawUrl !== CHAT_COMPLETIONS_URL
  ) {
    return `Magpie blocked an unexpected provider path; only ${CHAT_COMPLETIONS_URL} is allowed.`;
  }
  return undefined;
}

/** Decodes an `ArrayBuffer` or typed view as strict UTF-8 or `undefined`. */
function _decodeUtf8Bytes(
  bytes: ArrayBuffer | ArrayBufferView,
): string | undefined {
  try {
    const view = ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return undefined;
  }
}

/** Reads UTF-8 request body text without consuming or mutating the caller. */
async function _readBodyText(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): Promise<string | undefined> {
  const body = options.init?.body;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") {
      return body;
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return _decodeUtf8Bytes(body);
    }
    if (body instanceof Blob) {
      try {
        return _decodeUtf8Bytes(await body.arrayBuffer());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (_isRequestLike(options.input)) {
    if (options.input.bodyUsed) {
      return undefined;
    }
    try {
      return _decodeUtf8Bytes(await options.input.clone().arrayBuffer());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Validates serialized chat JSON and enforces the exact fixed model ID. */
function _parseChatPayload(bodyText: string): PayloadValidationResult {
  let raw: unknown;
  try {
    raw = JSON.parse(bodyText) as unknown;
  } catch {
    return {
      ok: false,
      code: "chat-invalid-payload",
      message: `Magpie blocked a malformed JSON payload on ${CHAT_COMPLETIONS_URL}.`,
    };
  }
  const parsed = CHAT_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "chat-invalid-payload",
      message: `Magpie blocked an invalid chat request payload on ${CHAT_COMPLETIONS_URL}.`,
    };
  }
  if (parsed.data.model !== MAGPIE_MODEL.id) {
    return {
      ok: false,
      code: "chat-model-drift",
      message: `Magpie blocked a provider chat request targeting a model other than ${MAGPIE_MODEL.id}.`,
    };
  }
  return {
    ok: true,
    payload: { messages: parsed.data.messages, tools: parsed.data.tools },
  };
}

/** Validates URL, model lock, and HTTP POST contract before reading body. */
function _assertRequestHeaderContract(
  options: Readonly<ValidateRequestOptions>,
): void {
  const urlViolation = _describeUrlViolation({
    rawUrl: options.rawUrl,
    parsedUrl: options.parsedUrl,
  });
  if (urlViolation !== undefined) {
    _latchAndThrow({
      state: options.state,
      code: "chat-endpoint-drift",
      message: urlViolation,
      fix: `Ensure Magpie targets ${CHAT_COMPLETIONS_URL} directly, then relaunch Magpie.`,
    });
  }
  const modelCheck =
    options.precheckedModel ??
    _evaluateModelLock(options.state.options.checkModel);
  if (!modelCheck.ok) {
    _latchAndThrow({
      state: options.state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
  const method = _extractMethod({ input: options.input, init: options.init });
  if (method !== "POST") {
    _latchAndThrow({
      state: options.state,
      code: "chat-invalid-method",
      message: `Magpie blocked non-POST method ${method} on ${CHAT_COMPLETIONS_URL}.`,
      fix: "Relaunch Magpie without modifying provider transport settings.",
    });
  }
}

/** Reads and validates the chat body without mutating caller data. */
async function _readAndParseChatBody(
  options: Readonly<ReadChatBodyOptions>,
): Promise<ParsedChatPayload> {
  const bodyText = await _readBodyText({
    input: options.input,
    init: options.init,
  });
  _assertActiveAndUnlatched({
    state: options.state,
    callerSignal: options.callerSignal,
  });
  if (bodyText === undefined) {
    _latchAndThrow({
      state: options.state,
      code: "chat-invalid-payload",
      message: `Magpie blocked a provider chat request with a missing or unsupported body on ${CHAT_COMPLETIONS_URL}.`,
      fix: "Relaunch Magpie and retry with a valid chat request.",
    });
  }
  const parsed = _parseChatPayload(bodyText);
  if (!parsed.ok) {
    _latchAndThrow({
      state: options.state,
      code: parsed.code,
      message: parsed.message,
      fix: `Verify Magpie targets ${MAGPIE_MODEL.id} at ${CHAT_COMPLETIONS_URL}, then relaunch Magpie.`,
    });
  }
  return parsed.payload;
}

/** Validates URL, lock, HTTP method, and payload model before any send. */
async function _validateProviderRequest(
  options: Readonly<ValidateRequestOptions>,
): Promise<ParsedChatPayload> {
  _assertRequestHeaderContract(options);
  return await _readAndParseChatBody({
    state: options.state,
    input: options.input,
    init: options.init,
    callerSignal: options.callerSignal,
  });
}

/** Returns true when the current fetch belongs to a hook-prepared turn. */
function _isNormalPreparedTurn(state: Readonly<TransportState>): boolean {
  if (state.options.isPreparedTurn !== undefined) {
    return state.options.isPreparedTurn();
  }
  return (
    state.options.session.getSnapshot().isGenerating &&
    state.pendingAuxiliaryTokens.size === 0 &&
    state.reservedAuxiliaryTokens.size === 0
  );
}

/** Aligns hook estimate and clears stale attempt counts for normal turns. */
function _prepareAccounting(
  options: Readonly<{
    state: Readonly<TransportState>;
    payload: Readonly<ParsedChatPayload>;
    isNormalTurn: boolean;
  }>,
): void {
  if (!options.isNormalTurn) {
    return;
  }
  options.state.options.accounting.begin({
    messages: options.payload.messages,
    tools: options.payload.tools,
  });
  options.state.options.accounting.resetAttempt();
}

/** Removes an auxiliary token from pending and reserved tracking sets. */
function _clearAuxiliaryToken(
  options: Readonly<{ state: TransportState; token: object | undefined }>,
): void {
  if (options.token === undefined) {
    return;
  }
  options.state.pendingAuxiliaryTokens.delete(options.token);
  options.state.reservedAuxiliaryTokens.delete(options.token);
  if (options.state.reservedAuxiliaryTokens.size === 0) {
    options.state.auxiliaryOwnsReservation = false;
  }
}

/** Releases an auxiliary reservation only when it owns the last active one. */
function _releaseAuxiliaryReservation(
  options: Readonly<{ state: TransportState; token: object | undefined }>,
): void {
  if (options.token === undefined) {
    return;
  }
  options.state.pendingAuxiliaryTokens.delete(options.token);
  const wasReserved = options.state.reservedAuxiliaryTokens.delete(
    options.token,
  );
  if (!wasReserved) {
    return;
  }
  if (
    options.state.reservedAuxiliaryTokens.size > 0 ||
    !options.state.auxiliaryOwnsReservation
  ) {
    return;
  }
  options.state.auxiliaryOwnsReservation = false;
  if (
    _isTransportActive(options.state) &&
    options.state.options.session.getFailure() === undefined
  ) {
    options.state.options.session.cancelAttempt();
  }
}

/** Builds the forwarded `RequestInit` without mutating caller options. */
function _buildForwardInit(
  options: Readonly<{
    init: RequestInit | undefined;
    dispatcher: Dispatcher;
    signal: AbortSignal;
  }>,
): DispatcherFetchInit {
  const baseInit: DispatcherFetchInit =
    options.init === undefined ? {} : { ...options.init };
  baseInit.dispatcher = options.dispatcher;
  baseInit.redirect = "manual";
  baseInit.signal = options.signal;
  return baseInit;
}

/** Finalizes an auxiliary 2xx response that carries no readable body. */
async function _finalizeNullBodyAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Promise<Response> {
  const { state, response, token, callerSignal } = options;
  if (!_isTransportActive(state)) {
    _clearAuxiliaryToken({ state, token });
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  try {
    const outcome = await state.options.session.complete({
      signal: callerSignal,
    });
    _clearAuxiliaryToken({ state, token });
    if (!outcome.ok) {
      throw new Error(outcome.failure.message);
    }
    return response;
  } catch (error: unknown) {
    _releaseAuxiliaryReservation({ state, token });
    throw error;
  }
}

/** Creates an O(1)-memory incremental SSE `data: [DONE]` event detector. */
function _createSseDoneTracker(): SseDoneTracker {
  return {
    decoder: new TextDecoder("utf-8"),
    lineBuffer: "",
    isLineOverflow: false,
    pendingCr: false,
    eventState: "empty",
    sawDone: false,
  };
}

/** Updates `tracker` for one completed SSE line without retaining payloads. */
function _applySseLine(
  options: Readonly<{
    tracker: SseDoneTracker;
    line: string;
    isOverflow: boolean;
  }>,
): void {
  const { tracker, line, isOverflow } = options;
  if (isOverflow) {
    if (line.startsWith("data:")) {
      tracker.eventState = "other";
    }
    return;
  }
  if (line === "") {
    if (tracker.eventState === "done") {
      tracker.sawDone = true;
    }
    tracker.eventState = "empty";
    return;
  }
  if (line === "data") {
    tracker.eventState = "other";
    return;
  }
  if (!line.startsWith("data:")) {
    return;
  }
  const rawValue = line.slice(5);
  const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
  tracker.eventState =
    tracker.eventState === "empty" && value === "[DONE]" ? "done" : "other";
}

/** Appends an incomplete line fragment to `tracker` within bounded memory. */
function _appendSseTail(
  options: Readonly<{ tracker: SseDoneTracker; fragment: string }>,
): void {
  const { tracker, fragment } = options;
  if (tracker.isLineOverflow) {
    return;
  }
  const combined = `${tracker.lineBuffer}${fragment}`;
  if (combined.length > MAX_SSE_DONE_LINE_LENGTH) {
    tracker.lineBuffer = combined.slice(0, MAX_SSE_DONE_LINE_LENGTH);
    tracker.isLineOverflow = true;
    return;
  }
  tracker.lineBuffer = combined;
}

/** Feeds one `Uint8Array` chunk into `tracker` and returns true on `[DONE]`. */
function _feedSseChunk(
  options: Readonly<{ tracker: SseDoneTracker; chunk: Uint8Array }>,
): boolean {
  const { tracker, chunk } = options;
  let text = tracker.decoder.decode(chunk, { stream: true });
  if (text.length === 0) {
    return tracker.sawDone;
  }
  if (tracker.pendingCr) {
    tracker.pendingCr = false;
    if (text.startsWith("\n")) {
      text = text.slice(1);
      if (text.length === 0) {
        return tracker.sawDone;
      }
    }
  }
  tracker.pendingCr = text.endsWith("\r");
  const parts = text.split(SSE_LINE_SPLIT_PATTERN);
  const tail = parts[parts.length - 1] ?? "";
  if (parts.length === 1) {
    _appendSseTail({ tracker, fragment: tail });
    return tracker.sawDone;
  }
  const firstSegment = parts[0] ?? "";
  const firstOverflow =
    tracker.isLineOverflow ||
    tracker.lineBuffer.length + firstSegment.length > MAX_SSE_DONE_LINE_LENGTH;
  const firstLine = tracker.isLineOverflow
    ? tracker.lineBuffer
    : `${tracker.lineBuffer}${firstSegment}`;
  _applySseLine({ tracker, line: firstLine, isOverflow: firstOverflow });
  parts.slice(1, -1).forEach((segment) => {
    _applySseLine({
      tracker,
      line: segment,
      isOverflow: segment.length > MAX_SSE_DONE_LINE_LENGTH,
    });
  });
  tracker.isLineOverflow = tail.length > MAX_SSE_DONE_LINE_LENGTH;
  tracker.lineBuffer = tracker.isLineOverflow
    ? tail.slice(0, MAX_SSE_DONE_LINE_LENGTH)
    : tail;
  return tracker.sawDone;
}

/** Returns true when `response` carries an OK SSE `text/event-stream` body. */
function _isOkSseResponse(response: Response): boolean {
  if (!response.ok) {
    return false;
  }
  const contentType = response.headers.get("content-type");
  return (
    contentType !== null &&
    contentType.toLowerCase().includes("text/event-stream")
  );
}

type AuxiliaryPassthroughOptions = {
  state: TransportState;
  response: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  token: object;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

type AuxiliaryStreamRuntime = {
  state: TransportState;
  response: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  token: object;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  sseTracker: SseDoneTracker | undefined;
  hasCompleted: boolean;
  isSettled: boolean;
  controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  attachAbort: () => void;
  detachAbort: () => void;
};

/** Aborts an active auxiliary stream and releases its session reservation. */
function _abortAuxiliaryStream(runtime: AuxiliaryStreamRuntime): void {
  if (runtime.isSettled) {
    return;
  }
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    _releaseAuxiliaryReservation({
      state: runtime.state,
      token: runtime.token,
    });
  }
  const reason = runtime.callerSignal?.aborted
    ? runtime.callerSignal.reason
    : runtime.combinedSignal.reason;
  try {
    runtime.controller?.error(_toAbortError(reason));
  } catch {
    // Ignore if controller is already closed or errored.
  }
  void runtime.reader.cancel(runtime.combinedSignal.reason).catch(() => {});
}

/** Rejects an auxiliary stream when its transport is no longer active. */
function _failInactiveAuxiliaryStream(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): void {
  const { runtime, controller } = options;
  runtime.isSettled = true;
  runtime.detachAbort();
  _clearAuxiliaryToken({ state: runtime.state, token: runtime.token });
  void runtime.reader.cancel("transport-inactive").catch(() => {});
  controller.error(
    new Error(
      "Magpie chat transport is no longer active for the current session.",
    ),
  );
}

/** Runs `session.complete()` before enqueuing an SSE `[DONE]` chunk. */
async function _completeBeforeSseDone(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    chunkValue: Uint8Array;
  }>,
): Promise<void> {
  const { runtime, controller, chunkValue } = options;
  if (!_isTransportActive(runtime.state)) {
    _failInactiveAuxiliaryStream({ runtime, controller });
    return;
  }
  runtime.detachAbort();
  try {
    const outcome = await runtime.state.options.session.complete({
      signal: runtime.callerSignal,
    });
    _clearAuxiliaryToken({ state: runtime.state, token: runtime.token });
    if (runtime.isSettled) {
      return;
    }
    if (!outcome.ok) {
      runtime.isSettled = true;
      void runtime.reader.cancel(outcome.failure.message).catch(() => {});
      controller.error(new Error(outcome.failure.message));
      return;
    }
    runtime.hasCompleted = true;
    if (runtime.combinedSignal.aborted) {
      _abortAuxiliaryStream(runtime);
      return;
    }
    runtime.attachAbort();
    controller.enqueue(chunkValue);
  } catch (error: unknown) {
    _releaseAuxiliaryReservation({
      state: runtime.state,
      token: runtime.token,
    });
    if (runtime.isSettled) {
      return;
    }
    runtime.isSettled = true;
    void runtime.reader.cancel(error).catch(() => {});
    controller.error(error);
  }
}

/** Runs EOF completion on an auxiliary 2xx stream with cancel guards. */
async function _handleAuxiliaryEof(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): Promise<void> {
  const { runtime, controller } = options;
  runtime.detachAbort();
  if (runtime.hasCompleted) {
    runtime.isSettled = true;
    controller.close();
    return;
  }
  if (!_isTransportActive(runtime.state)) {
    _failInactiveAuxiliaryStream({ runtime, controller });
    return;
  }
  try {
    const outcome = await runtime.state.options.session.complete({
      signal: runtime.callerSignal,
    });
    _clearAuxiliaryToken({ state: runtime.state, token: runtime.token });
    if (runtime.isSettled) {
      return;
    }
    runtime.isSettled = true;
    if (!outcome.ok) {
      controller.error(new Error(outcome.failure.message));
      return;
    }
    runtime.hasCompleted = true;
    controller.close();
  } catch (error: unknown) {
    _releaseAuxiliaryReservation({
      state: runtime.state,
      token: runtime.token,
    });
    if (runtime.isSettled) {
      return;
    }
    runtime.isSettled = true;
    controller.error(error);
  }
}

/** Handles one read error during `_pullAuxiliaryChunk` without double error. */
function _handleAuxiliaryPullError(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    error: unknown;
  }>,
): void {
  const { runtime, controller, error } = options;
  if (runtime.isSettled) {
    return;
  }
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    _releaseAuxiliaryReservation({
      state: runtime.state,
      token: runtime.token,
    });
  }
  controller.error(error);
}

/** Pulls one auxiliary pass-through chunk and handles `[DONE]` or EOF. */
async function _pullAuxiliaryChunk(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): Promise<void> {
  const { runtime, controller } = options;
  if (runtime.isSettled) {
    return;
  }
  if (runtime.combinedSignal.aborted) {
    _abortAuxiliaryStream(runtime);
    return;
  }
  try {
    const chunk = await runtime.reader.read();
    if (runtime.isSettled) {
      return;
    }
    if (runtime.combinedSignal.aborted) {
      _abortAuxiliaryStream(runtime);
      return;
    }
    if (chunk.done) {
      await _handleAuxiliaryEof({ runtime, controller });
      return;
    }
    const sawSseDone =
      !runtime.hasCompleted &&
      runtime.sseTracker !== undefined &&
      _feedSseChunk({ tracker: runtime.sseTracker, chunk: chunk.value });
    if (sawSseDone) {
      await _completeBeforeSseDone({
        runtime,
        controller,
        chunkValue: chunk.value,
      });
      return;
    }
    controller.enqueue(chunk.value);
  } catch (error: unknown) {
    _handleAuxiliaryPullError({ runtime, controller, error });
  }
}

/** Cancels an auxiliary stream cleanly on early consumer cancellation. */
async function _cancelAuxiliaryStream(
  options: Readonly<{ runtime: AuxiliaryStreamRuntime; reason: unknown }>,
): Promise<void> {
  const { runtime, reason } = options;
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    _releaseAuxiliaryReservation({
      state: runtime.state,
      token: runtime.token,
    });
  }
  try {
    await runtime.reader.cancel(reason);
  } catch {
    // Ignore secondary reader cancel errors.
  }
}

/** Initializes runtime state for an auxiliary pass-through stream. */
function _createAuxiliaryRuntime(
  options: Readonly<AuxiliaryPassthroughOptions>,
): AuxiliaryStreamRuntime {
  const runtime: AuxiliaryStreamRuntime = {
    state: options.state,
    response: options.response,
    reader: options.reader,
    token: options.token,
    callerSignal: options.callerSignal,
    combinedSignal: options.combinedSignal,
    sseTracker: _isOkSseResponse(options.response)
      ? _createSseDoneTracker()
      : undefined,
    hasCompleted: false,
    isSettled: false,
    controller: undefined,
    attachAbort: () => {},
    detachAbort: () => {},
  };
  const onAbort = () => {
    _abortAuxiliaryStream(runtime);
  };
  runtime.attachAbort = () => {
    if (!runtime.combinedSignal.aborted) {
      runtime.combinedSignal.addEventListener("abort", onAbort, { once: true });
    }
  };
  runtime.detachAbort = () => {
    runtime.combinedSignal.removeEventListener("abort", onAbort);
  };
  runtime.attachAbort();
  return runtime;
}

/** Creates a single-pass ReadableStream that cleans up an auxiliary stream. */
function _createAuxiliaryPassthroughStream(
  options: Readonly<AuxiliaryPassthroughOptions>,
): ReadableStream<Uint8Array> {
  const runtime = _createAuxiliaryRuntime(options);
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      runtime.controller = controller;
      if (runtime.combinedSignal.aborted) {
        _abortAuxiliaryStream(runtime);
      }
    },
    pull: (controller) => {
      return _pullAuxiliaryChunk({ runtime, controller });
    },
    cancel: (reason) => {
      return _cancelAuxiliaryStream({ runtime, reason });
    },
  });
}

/** Releases non-2xx auxiliary responses immediately or wraps 2xx streams. */
async function _wrapAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Promise<Response> {
  const { state, response, token } = options;
  if (!response.ok) {
    _releaseAuxiliaryReservation({ state, token });
    return response;
  }
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    return await _finalizeNullBodyAuxiliaryResponse(options);
  }
  const passthrough = _createAuxiliaryPassthroughStream({
    state,
    response,
    reader: response.body.getReader(),
    token,
    callerSignal: options.callerSignal,
    combinedSignal: options.combinedSignal,
  });
  return new Response(passthrough, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Classifies a fetch rejection without latching ordinary transport errors. */
function _handleForwardError(options: Readonly<ForwardErrorOptions>): never {
  const { state, error, callerSignal, auxiliaryToken } = options;
  if (callerSignal?.aborted) {
    _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
    throw _toAbortError(callerSignal.reason);
  }
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    throw new Error(latched.message);
  }
  if (!_isTransportActive(state) || state.options.session.signal.aborted) {
    _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
    throw _toAbortError(state.options.session.signal.reason);
  }
  if (_isRedirectError(error)) {
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    _latchAndThrow({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked a redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
  throw error;
}

/** Rejects aborted, stale, redirected, or lock-drifted provider responses. */
async function _rejectIfResponseBlocked(
  options: Readonly<PostResponseOptions>,
): Promise<void> {
  const { state, response, callerSignal, auxiliaryToken } = options;
  if (callerSignal?.aborted) {
    await _cancelResponseBody(response);
    _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
    throw _toAbortError(callerSignal.reason);
  }
  if (
    !_isTransportActive(state) ||
    state.options.session.getFailure() !== undefined ||
    state.options.session.signal.aborted
  ) {
    await _cancelResponseBody(response);
    _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
    _assertActiveAndUnlatched({ state, callerSignal });
  }
  if (_isRedirectResponse(response)) {
    await _cancelResponseBody(response);
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    _latchAndThrow({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked an HTTP ${response.status} redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  if (!_evaluateModelLock(state.options.checkModel).ok) {
    await _cancelResponseBody(response);
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    _latchAndThrow({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat response because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
}

/** Inspects a fetched response before handing it to the SDK. */
async function _finalizeProviderResponse(
  options: Readonly<PostResponseOptions>,
): Promise<Response> {
  await _rejectIfResponseBlocked(options);
  return options.auxiliaryToken === undefined
    ? options.response
    : await _wrapAuxiliaryResponse({
        state: options.state,
        response: options.response,
        token: options.auxiliaryToken,
        callerSignal: options.callerSignal,
        combinedSignal: options.combinedSignal,
      });
}

/** Rechecks ownership, latch, cancellation, and lock immediately pre-send. */
function _recheckImmediatelyBeforeSend(
  options: Readonly<{
    state: TransportState;
    callerSignal: AbortSignal | undefined;
    auxiliaryToken: object | undefined;
  }>,
): void {
  const { state, callerSignal, auxiliaryToken } = options;
  try {
    _assertActiveAndUnlatched({ state, callerSignal });
  } catch (error: unknown) {
    _releaseAuxiliaryReservation({ state, token: auxiliaryToken });
    throw error;
  }
  if (!_evaluateModelLock(state.options.checkModel).ok) {
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    _latchAndThrow({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
}

/** Runs `beforeAttempt()` while tracking normal vs auxiliary ownership. */
async function _acquireAttemptReservation(
  options: Readonly<{
    state: TransportState;
    callerSignal: AbortSignal | undefined;
    isNormalTurn: boolean;
  }>,
): Promise<object | undefined> {
  const { state, callerSignal, isNormalTurn } = options;
  if (isNormalTurn) {
    state.auxiliaryOwnsReservation = false;
  }
  const auxiliaryToken = isNormalTurn ? undefined : {};
  if (auxiliaryToken !== undefined) {
    state.pendingAuxiliaryTokens.add(auxiliaryToken);
  }
  let attemptOutcome: SessionCheckOutcome;
  try {
    attemptOutcome = await state.options.session.beforeAttempt(callerSignal);
  } catch (error: unknown) {
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    throw error;
  }
  if (!attemptOutcome.ok) {
    _clearAuxiliaryToken({ state, token: auxiliaryToken });
    throw new Error(attemptOutcome.failure.message);
  }
  if (auxiliaryToken !== undefined) {
    state.pendingAuxiliaryTokens.delete(auxiliaryToken);
    state.reservedAuxiliaryTokens.add(auxiliaryToken);
    state.auxiliaryOwnsReservation = true;
  } else {
    state.auxiliaryOwnsReservation = false;
  }
  return auxiliaryToken;
}

/** Runs pre-attempt check, rechecks gates, sends, and inspects response. */
async function _executeProviderAttempt(
  options: Readonly<SendAttemptOptions>,
): Promise<Response> {
  const { state, input, init, callerSignal, isNormalTurn } = options;
  const auxiliaryToken = await _acquireAttemptReservation({
    state,
    callerSignal,
    isNormalTurn,
  });
  _recheckImmediatelyBeforeSend({ state, callerSignal, auxiliaryToken });
  const combinedSignal =
    callerSignal === undefined
      ? state.options.session.signal
      : AbortSignal.any([callerSignal, state.options.session.signal]);
  let response: Response;
  try {
    response = await state.baseFetch(
      input,
      _buildForwardInit({
        init,
        dispatcher: state.options.dispatcher,
        signal: combinedSignal,
      }),
    );
  } catch (error: unknown) {
    _handleForwardError({ state, error, callerSignal, auxiliaryToken });
  }
  return await _finalizeProviderResponse({
    state,
    response,
    callerSignal,
    combinedSignal,
    auxiliaryToken,
  });
}

/** Routes one intercepted `globalThis.fetch` call through Magpie guards. */
async function _handleGuardedFetch(
  options: Readonly<{
    state: TransportState;
    input: FetchInput;
    init: RequestInit | undefined;
  }>,
): Promise<Response> {
  const { state, input, init } = options;
  const rawUrl = _extractRawUrl(input);
  const parsedUrl = _tryParseUrl(rawUrl);
  const classified = _classifyProviderRequest({ state, rawUrl, parsedUrl });
  if (!classified.isProvider) {
    return await state.baseFetch(input, init);
  }
  const callerSignal = _extractCallerSignal({ input, init });
  _assertActiveAndUnlatched({ state, callerSignal });
  const payload = await _validateProviderRequest({
    state,
    input,
    init,
    rawUrl,
    parsedUrl,
    callerSignal,
    precheckedModel: classified.modelCheck,
  });
  const isNormalTurn = _isNormalPreparedTurn(state);
  _prepareAccounting({ state, payload, isNormalTurn });
  return await _executeProviderAttempt({
    state,
    input,
    init,
    callerSignal,
    isNormalTurn,
  });
}

/** Marks `state` disposed and clears all tracked auxiliary reservations. */
function _deactivateTransportState(state: TransportState): void {
  state.isDisposed = true;
  state.pendingAuxiliaryTokens.clear();
  state.reservedAuxiliaryTokens.clear();
  state.auxiliaryOwnsReservation = false;
}

/**
 * Installs Magpie's narrowly scoped provider chat transport wrapper on
 * `globalThis.fetch` and returns an idempotent cleanup function.
 *
 * Captures the active fetch without mutating the global Undici dispatcher or
 * stacking over an existing Magpie wrapper. Enforces exact loopback endpoint,
 * POST, fixed model ID, lock validity, per-attempt lease checks, direct
 * dispatch, manual redirect denial, estimate alignment, and auxiliary stream
 * cleanup while delegating unrelated fetches unchanged.
 */
export function installChatTransport(
  options: Readonly<InstallChatTransportOptions>,
): () => void {
  const currentFetch = globalThis.fetch as TaggedFetch;
  const priorRecord = currentFetch[TRANSPORT_RECORD_SYMBOL];
  const baseFetch = priorRecord?.baseFetch ?? currentFetch;
  priorRecord?.markSuperseded();

  const state: TransportState = {
    options,
    baseFetch,
    isDisposed: false,
    pendingAuxiliaryTokens: new Set(),
    reservedAuxiliaryTokens: new Set(),
    auxiliaryOwnsReservation: false,
  };

  const wrappedFetch: TaggedFetch = (input, init) => {
    return _handleGuardedFetch({ state, input, init });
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

  return () => {
    _deactivateTransportState(state);
    if (globalThis.fetch === wrappedFetch) {
      globalThis.fetch = baseFetch;
    }
  };
}
