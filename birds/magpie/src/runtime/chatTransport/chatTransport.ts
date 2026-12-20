import { createHash } from "node:crypto";
import type { Dispatcher } from "undici";
import { z } from "zod";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type { InputAccounting } from "../inputIntegrity/inputIntegrity.ts";
import type {
  ChildSession,
  CompleteAttemptOptions,
  SessionCheckOutcome,
  SessionFailure,
  SessionReservationToken,
  SessionStateSnapshot,
} from "../session/session.ts";

/** Exact prescribed local chat completions endpoint for Magpie. */
export const CHAT_COMPLETIONS_URL =
  `${MAGPIE_MODEL.baseUrl}/chat/completions` as const;

/** Internal request header correlating a normal turn with its physical send. */
export const MAGPIE_TURN_CORRELATION_HEADER =
  "x-magpie-turn-correlation" as const;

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
const TERMINAL_BLOCK_STATUS = 403;
const TERMINAL_BLOCK_TYPE = "magpie_runtime_blocked";
const TERMINAL_BLOCK_HEADER = "x-magpie-runtime-blocked";
const RUN_ABORTED_STATUS = 499;
const RUN_ABORTED_TYPE = "magpie_run_aborted";
const RUN_ABORTED_HEADER = "x-magpie-run-aborted";
const MAX_SSE_DONE_LINE_LENGTH = 16;
const MAX_TRACKED_AUXILIARY_TOKENS = 128;
const MULTIPLE_PENDING_HEADERS_MESSAGE =
  "Magpie blocked an ambiguous provider request because multiple pending turn headers preceded preparation.";
const PENDING_HEADER_OVERFLOW_MESSAGE =
  "Magpie blocked an ambiguous provider request because pending turn header tracking overflowed before preparation.";
const SSE_LINE_SPLIT_PATTERN = /\r\n|\n|\r/;
const CHAT_PAYLOAD_SCHEMA = z.looseObject({
  model: z.string(),
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
  stream: z.boolean().nullable().optional(),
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
export type ChatTransportAccounting = Pick<InputAccounting, "begin">;

/** Options controlling whether `dispose` leaves a detached admission gate. */
export type ChatTransportDisposeOptions = {
  /** Keep a fail-closed admission gate on `globalThis.fetch` for reload. */
  keepGate?: boolean;
};

/** Idempotent cleanup callback returned by `installChatTransport`. */
export type ChatTransportCleanup = (
  options?: Readonly<ChatTransportDisposeOptions>,
) => void;

/** Inputs describing a physical provider request for turn correlation. */
export type CorrelateAttemptInput = {
  /** Stripped internal correlation token from `before_provider_headers`. */
  correlationToken: string | undefined;
  /** Canonical SHA-256 digest of compact `{ messages, tools }` JSON. */
  payloadHash: string;
};

/** Correlation classification for one physical provider chat request. */
export type AttemptCorrelationResult =
  | {
      kind: "primary";
      shouldRecomputeEstimate: boolean;
      onAttemptSettled: (succeeded2xx: boolean) => void;
    }
  | { kind: "auxiliary" }
  | { kind: "reject-ambiguous"; message: string };

/** Single production turn correlator tracking prepared and physical turns. */
export type TurnCorrelator = {
  /** Records the private header nonce issued by `before_provider_headers`. */
  recordHeaderToken: (token: string) => void;
  /** Records a standalone auxiliary nonce outside pending primary tracking. */
  recordAuxiliaryHeaderToken: (token: string) => void;
  /** Begins tracking one prepared primary turn from its hook payload. */
  beginPreparedTurn: (
    payload: Readonly<{
      messages: readonly unknown[];
      tools?: readonly unknown[];
    }>,
  ) => void;
  /** Classifies a physical fetch as primary, auxiliary, or ambiguous. */
  correlate: (
    input: Readonly<CorrelateAttemptInput>,
  ) => AttemptCorrelationResult;
  /** Returns true only after a correlated physical primary got HTTP 2xx. */
  hasConfirmedPrimaryResponse: () => boolean;
  /** Returns true while a primary turn has been prepared and not cleared. */
  isPrepared: () => boolean;
  /** Returns true when `correlationToken` matches the active prepared turn. */
  matchesPreparedTurn: (correlationToken: string | undefined) => boolean;
  /** Returns an ambiguity message if prepared turn ownership is ambiguous. */
  getPreparedAmbiguity: () => string | undefined;
  /** Retires unused pending nonces to auxiliary scope (e.g. after summary). */
  clearPendingHeader: () => void;
  /** Clears prepared turn state and retires any unused pending nonces. */
  clear: () => void;
};

/** Dependencies for installing Magpie's guarded provider chat transport. */
export type InstallChatTransportOptions = {
  /** Active child session coordinator gating physical provider sends. */
  session: Readonly<ChatTransportSession>;
  /** Per-request input integrity tracker aligned per attempt. */
  accounting: Readonly<ChatTransportAccounting>;
  /** Private direct Undici dispatcher bypassing environment proxies. */
  dispatcher: Dispatcher;
  /** Verifies the locked model and provider endpoint before each send. */
  checkModel: () => ChatModelCheckResult;
  /** Optional per-request correlator distinguishing primary and auxiliary. */
  correlateAttempt?: (
    input: Readonly<CorrelateAttemptInput>,
  ) => AttemptCorrelationResult;
  /**
   * Optional accessor returning the active prepared run's `AbortSignal` when
   * `correlationToken` belongs to that prepared turn (`undefined` for
   * independent auxiliary calls or when no primary turn is prepared).
   */
  getPreparedRunSignal?: (correlationToken?: string) => AbortSignal | undefined;
  /** Optional callback invoked when a retained detached gate blocks a send. */
  onGateBlocked?: () => Error;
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
  disposeController: AbortController;
};

type AuxiliaryReservationHandle = {
  token: SessionReservationToken;
  isReserved: boolean;
  isSettled: boolean;
};

type CapturedRequestOptions = Pick<
  RequestInit,
  | "cache"
  | "credentials"
  | "integrity"
  | "keepalive"
  | "mode"
  | "referrer"
  | "referrerPolicy"
>;

type CapturedBodySource =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "blob"; blob: Blob }
  | { kind: "cloned-request"; cloned: Request }
  | { kind: "invalid" };

type CapturedAdmissionHeader = {
  url: string;
  parsedUrl: URL | undefined;
  method: string;
  headers: ReadonlyArray<readonly [string, string]>;
  correlationToken: string | undefined;
  requestOptions: Readonly<CapturedRequestOptions>;
  callerSignal: AbortSignal | undefined;
  bodySource: CapturedBodySource;
};

type RequestSnapshot = {
  url: string;
  method: string;
  headers: ReadonlyArray<readonly [string, string]>;
  correlationToken: string | undefined;
  bodyBytes: Uint8Array;
  isStreamed: boolean;
  requestOptions: Readonly<CapturedRequestOptions>;
  callerSignal: AbortSignal | undefined;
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
  isStreamed: boolean;
};

type PayloadValidationResult =
  | { ok: true; payload: ParsedChatPayload }
  | { ok: false; code: string; message: string };

type ValidatedProviderRequest =
  | { ok: true; snapshot: RequestSnapshot; payload: ParsedChatPayload }
  | { ok: false; response: Response };

type AcquiredBodyBytes =
  | { kind: "bytes"; bytes: Uint8Array | undefined }
  | { kind: "blocked"; response: Response };

type AttemptReservationResult =
  | { ok: true; reservation: AuxiliaryReservationHandle | undefined }
  | { ok: false; response: Response };

type LatchFailureOptions = {
  state: Readonly<TransportState>;
  code: string;
  message: string;
  fix: string;
};

type ValidateAdmissionOptions = {
  state: Readonly<TransportState>;
  admission: Readonly<CapturedAdmissionHeader>;
  precheckedModel: NormalizedModelCheck | undefined;
  preparedRunSignal: AbortSignal | undefined;
};

type SendAttemptOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  isNormalTurn: boolean;
  preparedRunSignal: AbortSignal | undefined;
};

type AuxiliaryStreamOptions = {
  state: TransportState;
  response: Response;
  reservation: AuxiliaryReservationHandle;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

type ForwardErrorOptions = {
  state: TransportState;
  error: unknown;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
};

type PostResponseOptions = {
  state: TransportState;
  response: Response;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  reservation: AuxiliaryReservationHandle | undefined;
};

type AcquireAttemptOptions = {
  state: TransportState;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  isNormalTurn: boolean;
};

type ForwardSnapshotOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
};

type ExecuteCorrelatedOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  payload: Readonly<ParsedChatPayload>;
  correlation: AttemptCorrelationResult;
  preparedRunSignal: AbortSignal | undefined;
};

type ValidateAndExecuteOptions = {
  state: TransportState;
  admission: Readonly<CapturedAdmissionHeader>;
  precheckedModel: NormalizedModelCheck | undefined;
  preparedRunSignal: AbortSignal | undefined;
};

type ResolveBeforeAttemptErrorOptions = {
  state: Readonly<TransportState>;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  error: unknown;
};

type RecheckPreSendOptions = {
  state: TransportState;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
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

/** Starts cancelling an unread response body without blocking callers. */
function _cancelResponseBody(response: Response): void {
  try {
    if (response.body !== null && !response.bodyUsed) {
      void response.body.cancel().catch(() => {});
    }
  } catch {
    // Ignore cleanup errors on already-closed, locked, or aborted streams.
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
  return !state.isDisposed && state.options.session.isCurrent();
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

/** Builds a non-retryable HTTP 403 JSON response for terminal blocks. */
function _createTerminalBlockResponse(
  options: Readonly<{ code: string; message: string }>,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: options.message,
        type: TERMINAL_BLOCK_TYPE,
        code: options.code,
      },
    }),
    {
      status: TERMINAL_BLOCK_STATUS,
      statusText: "Forbidden",
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        [TERMINAL_BLOCK_HEADER]: options.code,
      },
    },
  );
}

/** Latches a sanitized transport failure and returns a terminal HTTP 403. */
function _latchAndBlock(options: Readonly<LatchFailureOptions>): Response {
  const failure = options.state.options.session.fail({
    available: false,
    code: options.code,
    message: options.message,
    fix: options.fix,
  });
  return _createTerminalBlockResponse({
    code: failure?.code ?? options.code,
    message: failure?.message ?? options.message,
  });
}

/** Builds a non-retryable HTTP 499 JSON response for a canceled run. */
function _createRunAbortedResponse(reason: unknown): Response {
  const detail =
    reason instanceof Error && reason.message !== ""
      ? reason.message
      : "Magpie canceled the provider chat request because the active run was aborted.";
  return new Response(
    JSON.stringify({
      error: {
        message: detail,
        type: RUN_ABORTED_TYPE,
        code: "run-aborted",
      },
    }),
    {
      status: RUN_ABORTED_STATUS,
      statusText: "Client Closed Request",
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        [RUN_ABORTED_HEADER]: "true",
      },
    },
  );
}

/** Throws caller abort when linked, else returns non-retryable HTTP 499. */
function _abortForCanceledPreparedRun(
  options: Readonly<{
    callerSignal: AbortSignal | undefined;
    preparedRunSignal: AbortSignal;
  }>,
): Response {
  if (options.callerSignal?.aborted) {
    throw _toAbortError(options.callerSignal.reason);
  }
  return _createRunAbortedResponse(options.preparedRunSignal.reason);
}

/** Combines defined `AbortSignal` instances without wrapping a single one. */
function _combineOptionalSignals(
  signals: ReadonlyArray<AbortSignal | undefined>,
): AbortSignal | undefined {
  const defined = signals.filter((signal): signal is AbortSignal => {
    return signal !== undefined;
  });
  if (defined.length === 0) {
    return undefined;
  }
  return defined.length === 1 ? defined[0] : AbortSignal.any(defined);
}

/** Reads the prepared run's `AbortSignal` scoped to `correlationToken`. */
function _readPreparedRunSignal(
  options: Readonly<{
    state: Readonly<TransportState>;
    correlationToken: string | undefined;
  }>,
): AbortSignal | undefined {
  const { state, correlationToken } = options;
  if (state.options.getPreparedRunSignal === undefined) {
    return undefined;
  }
  if (
    state.options.correlateAttempt === undefined &&
    !state.options.session.getSnapshot().isGenerating
  ) {
    return undefined;
  }
  return state.options.getPreparedRunSignal(correlationToken);
}

/** Returns HTTP 403 if latched; otherwise throws on inactive guard or abort. */
function _checkActiveOrBlocked(
  options: Readonly<{
    state: Readonly<TransportState>;
    callerSignal: AbortSignal | undefined;
  }>,
): Response | undefined {
  const latched = options.state.options.session.getFailure();
  if (latched !== undefined) {
    return _createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (!_isTransportActive(options.state)) {
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  if (options.callerSignal?.aborted) {
    throw _toAbortError(options.callerSignal.reason);
  }
  if (options.state.options.session.signal.aborted) {
    throw _toAbortError(options.state.options.session.signal.reason);
  }
  return undefined;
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

/** Captures immutable headers and strips the internal correlation tag. */
function _captureHeaders(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): {
  headers: Array<readonly [string, string]>;
  correlationToken: string | undefined;
} {
  const rawHeaders =
    options.init?.headers !== undefined
      ? options.init.headers
      : _isRequestLike(options.input)
        ? options.input.headers
        : undefined;
  const headers = new Headers(rawHeaders);
  const correlationToken =
    headers.get(MAGPIE_TURN_CORRELATION_HEADER) ?? undefined;
  headers.delete(MAGPIE_TURN_CORRELATION_HEADER);
  const initBody = options.init?.body;
  if (
    initBody !== undefined &&
    initBody !== null &&
    !headers.has("content-type")
  ) {
    if (typeof initBody === "string") {
      headers.set("content-type", "text/plain;charset=UTF-8");
    } else if (initBody instanceof Blob && initBody.type !== "") {
      headers.set("content-type", initBody.type);
    }
  }
  return { headers: [...headers.entries()], correlationToken };
}

/** Captures static non-body `RequestInit` metadata synchronously at entry. */
function _captureRequestOptions(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): CapturedRequestOptions {
  const request = _isRequestLike(options.input) ? options.input : undefined;
  const init = options.init;
  const captured: CapturedRequestOptions = {};
  const cache = init?.cache ?? request?.cache;
  if (cache !== undefined) {
    captured.cache = cache;
  }
  const credentials = init?.credentials ?? request?.credentials;
  if (credentials !== undefined) {
    captured.credentials = credentials;
  }
  const integrity = init?.integrity ?? request?.integrity;
  if (integrity !== undefined) {
    captured.integrity = integrity;
  }
  const keepalive = init?.keepalive ?? request?.keepalive;
  if (keepalive !== undefined) {
    captured.keepalive = keepalive;
  }
  const mode = init?.mode ?? request?.mode;
  if (mode !== undefined) {
    captured.mode = mode;
  }
  const referrer = init?.referrer ?? request?.referrer;
  if (referrer !== undefined) {
    captured.referrer = referrer;
  }
  const referrerPolicy = init?.referrerPolicy ?? request?.referrerPolicy;
  if (referrerPolicy !== undefined) {
    captured.referrerPolicy = referrerPolicy;
  }
  return captured;
}

/** Captures a private body source synchronously without mutating callers. */
function _captureBodySource(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): CapturedBodySource {
  const body = options.init?.body;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") {
      return { kind: "bytes", bytes: new TextEncoder().encode(body) };
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      const view = ArrayBuffer.isView(body)
        ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
        : new Uint8Array(body);
      return { kind: "bytes", bytes: view.slice() };
    }
    if (body instanceof Blob) {
      return { kind: "blob", blob: body };
    }
    return { kind: "invalid" };
  }
  if (_isRequestLike(options.input) && !options.input.bodyUsed) {
    try {
      return { kind: "cloned-request", cloned: options.input.clone() };
    } catch {
      return { kind: "invalid" };
    }
  }
  return { kind: "invalid" };
}

/** Captures immutable admission fields synchronously before any await. */
function _captureAdmissionHeader(
  options: Readonly<{
    input: FetchInput;
    init: RequestInit | undefined;
    rawUrl: string;
    parsedUrl: URL | undefined;
    callerSignal: AbortSignal | undefined;
  }>,
): CapturedAdmissionHeader {
  const capturedHeaders = _captureHeaders({
    input: options.input,
    init: options.init,
  });
  return {
    url: options.rawUrl,
    parsedUrl: options.parsedUrl,
    method: _extractMethod({ input: options.input, init: options.init }),
    headers: capturedHeaders.headers,
    correlationToken: capturedHeaders.correlationToken,
    requestOptions: _captureRequestOptions({
      input: options.input,
      init: options.init,
    }),
    callerSignal: options.callerSignal,
    bodySource: _captureBodySource({
      input: options.input,
      init: options.init,
    }),
  };
}

/** Races an async body read against `signal` so disposal settles at once. */
function _racePromiseWithSignal<TValue>(
  options: Readonly<{
    promise: Promise<TValue>;
    signal: AbortSignal;
    onAbort?: () => void;
  }>,
): Promise<TValue> {
  const { promise, signal, onAbort } = options;
  if (signal.aborted) {
    onAbort?.();
    void promise.catch(() => {});
    return Promise.reject(_toAbortError(signal.reason));
  }
  return new Promise<TValue>((resolve, reject) => {
    const onAbortEvent = (): void => {
      onAbort?.();
      reject(_toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbortEvent, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbortEvent);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbortEvent);
        reject(error);
      },
    );
  });
}

/** Concatenates copied `Uint8Array` chunks into a single private buffer. */
function _concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((sum, chunk) => {
    return sum + chunk.byteLength;
  }, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  chunks.forEach((chunk) => {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return combined;
}

/** Reads a cloned Request `ReadableStream` while observing `signal`. */
async function _readStreamBytesWithSignal(
  options: Readonly<{
    stream: ReadableStream<Uint8Array>;
    signal: AbortSignal;
  }>,
): Promise<Uint8Array> {
  const reader = options.stream.getReader();
  const chunks: Uint8Array[] = [];
  const cancelReader = (): void => {
    void reader.cancel(options.signal.reason).catch(() => {});
  };
  const readLoop = async (): Promise<Uint8Array> => {
    const chunk = await _racePromiseWithSignal({
      promise: reader.read(),
      signal: options.signal,
      onAbort: cancelReader,
    });
    if (chunk.done) {
      return _concatBytes(chunks);
    }
    chunks.push(chunk.value.slice());
    return await readLoop();
  };
  return await readLoop();
}

/** Materializes private body bytes from `bodySource` with cancellation. */
async function _readBodySourceBytes(
  options: Readonly<{
    bodySource: CapturedBodySource;
    signal: AbortSignal;
  }>,
): Promise<Uint8Array | undefined> {
  const { bodySource, signal } = options;
  if (bodySource.kind === "bytes") {
    return bodySource.bytes;
  }
  if (bodySource.kind === "blob") {
    const buffer = await _racePromiseWithSignal({
      promise: bodySource.blob.arrayBuffer(),
      signal,
    });
    return new Uint8Array(buffer);
  }
  if (bodySource.kind === "cloned-request") {
    const { cloned } = bodySource;
    if (cloned.body === null) {
      return undefined;
    }
    if (cloned.body !== undefined) {
      return await _readStreamBytesWithSignal({ stream: cloned.body, signal });
    }
    const buffer = await _racePromiseWithSignal({
      promise: cloned.arrayBuffer(),
      signal,
    });
    return new Uint8Array(buffer);
  }
  return undefined;
}

/** Builds an `AbortSignal` combining caller, run, session, and disposal. */
function _createAcquisitionSignal(
  options: Readonly<{
    state: Readonly<TransportState>;
    callerSignal: AbortSignal | undefined;
    preparedRunSignal: AbortSignal | undefined;
  }>,
): AbortSignal {
  const signals: AbortSignal[] = [
    options.state.options.session.signal,
    options.state.disposeController.signal,
  ];
  if (options.callerSignal !== undefined) {
    signals.push(options.callerSignal);
  }
  if (options.preparedRunSignal !== undefined) {
    signals.push(options.preparedRunSignal);
  }
  return AbortSignal.any(signals);
}

/** Validates serialized chat JSON, fixed model ID, and `stream` mode. */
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
    payload: {
      messages: parsed.data.messages,
      tools: parsed.data.tools,
      isStreamed: parsed.data.stream === true,
    },
  };
}

/** Validates URL, model lock, and HTTP POST contract before reading body. */
function _assertRequestHeaderContract(
  options: Readonly<ValidateAdmissionOptions>,
): Response | undefined {
  const { admission } = options;
  const urlViolation = _describeUrlViolation({
    rawUrl: admission.url,
    parsedUrl: admission.parsedUrl,
  });
  if (urlViolation !== undefined) {
    return _latchAndBlock({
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
    return _latchAndBlock({
      state: options.state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
  if (admission.method !== "POST") {
    return _latchAndBlock({
      state: options.state,
      code: "chat-invalid-method",
      message: `Magpie blocked non-POST method ${admission.method} on ${CHAT_COMPLETIONS_URL}.`,
      fix: "Relaunch Magpie without modifying provider transport settings.",
    });
  }
  return undefined;
}

/** Reads admission body bytes while honoring caller, run, and disposal. */
async function _acquireAdmissionBodyBytes(
  options: Readonly<{
    state: Readonly<TransportState>;
    admission: Readonly<CapturedAdmissionHeader>;
    preparedRunSignal: AbortSignal | undefined;
  }>,
): Promise<AcquiredBodyBytes> {
  const { state, admission, preparedRunSignal } = options;
  const acquisitionSignal = _createAcquisitionSignal({
    state,
    callerSignal: admission.callerSignal,
    preparedRunSignal,
  });
  try {
    const bytes = await _readBodySourceBytes({
      bodySource: admission.bodySource,
      signal: acquisitionSignal,
    });
    return { kind: "bytes", bytes };
  } catch (error: unknown) {
    const blocked = _checkActiveOrBlocked({
      state,
      callerSignal: admission.callerSignal,
    });
    if (blocked !== undefined) {
      return { kind: "blocked", response: blocked };
    }
    if (preparedRunSignal?.aborted) {
      return {
        kind: "blocked",
        response: _abortForCanceledPreparedRun({
          callerSignal: admission.callerSignal,
          preparedRunSignal,
        }),
      };
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    return { kind: "bytes", bytes: undefined };
  }
}

/** Builds a validated immutable `RequestSnapshot` from admission fields. */
function _buildRequestSnapshot(
  options: Readonly<{
    admission: Readonly<CapturedAdmissionHeader>;
    bodyBytes: Uint8Array;
    isStreamed: boolean;
  }>,
): RequestSnapshot {
  return {
    url: options.admission.url,
    method: options.admission.method,
    headers: options.admission.headers,
    correlationToken: options.admission.correlationToken,
    bodyBytes: options.bodyBytes,
    isStreamed: options.isStreamed,
    requestOptions: options.admission.requestOptions,
    callerSignal: options.admission.callerSignal,
  };
}

/** Decodes and validates serialized chat JSON bytes from admission. */
function _decodeAndParseAdmissionBody(
  options: Readonly<{
    state: Readonly<TransportState>;
    admission: Readonly<CapturedAdmissionHeader>;
    bodyBytes: Uint8Array | undefined;
  }>,
): ValidatedProviderRequest {
  const { state, admission, bodyBytes } = options;
  const bodyText =
    bodyBytes === undefined ? undefined : _decodeUtf8Bytes(bodyBytes);
  if (bodyBytes === undefined || bodyText === undefined) {
    return {
      ok: false,
      response: _latchAndBlock({
        state,
        code: "chat-invalid-payload",
        message: `Magpie blocked a provider chat request with a missing or unsupported body on ${CHAT_COMPLETIONS_URL}.`,
        fix: "Relaunch Magpie and retry with a valid chat request.",
      }),
    };
  }
  const parsed = _parseChatPayload(bodyText);
  if (!parsed.ok) {
    return {
      ok: false,
      response: _latchAndBlock({
        state,
        code: parsed.code,
        message: parsed.message,
        fix: `Verify Magpie targets ${MAGPIE_MODEL.id} at ${CHAT_COMPLETIONS_URL}, then relaunch Magpie.`,
      }),
    };
  }
  return {
    ok: true,
    payload: parsed.payload,
    snapshot: _buildRequestSnapshot({
      admission,
      bodyBytes,
      isStreamed: parsed.payload.isStreamed,
    }),
  };
}

/** Materializes body bytes, observes cancellation, and validates JSON. */
async function _materializeAndValidateSnapshot(
  options: Readonly<ValidateAdmissionOptions>,
): Promise<ValidatedProviderRequest> {
  const { state, admission, preparedRunSignal } = options;
  const acquired = await _acquireAdmissionBodyBytes({
    state,
    admission,
    preparedRunSignal,
  });
  if (acquired.kind === "blocked") {
    return { ok: false, response: acquired.response };
  }
  const blocked = _checkActiveOrBlocked({
    state,
    callerSignal: admission.callerSignal,
  });
  if (blocked !== undefined) {
    return { ok: false, response: blocked };
  }
  if (preparedRunSignal?.aborted) {
    return {
      ok: false,
      response: _abortForCanceledPreparedRun({
        callerSignal: admission.callerSignal,
        preparedRunSignal,
      }),
    };
  }
  return _decodeAndParseAdmissionBody({
    state,
    admission,
    bodyBytes: acquired.bytes,
  });
}

/** Validates admission header and captures the private request snapshot. */
async function _validateProviderRequest(
  options: Readonly<ValidateAdmissionOptions>,
): Promise<ValidatedProviderRequest> {
  const headerBlock = _assertRequestHeaderContract(options);
  if (headerBlock !== undefined) {
    return { ok: false, response: headerBlock };
  }
  return await _materializeAndValidateSnapshot(options);
}

/**
 * Computes a SHA-256 digest of compact `{ messages, tools }` JSON without
 * retaining prompt text, used to correlate prepared turns and retries.
 */
export function hashChatPayload(
  payload: Readonly<{
    messages: readonly unknown[];
    tools?: readonly unknown[];
  }>,
): string {
  const compactJson = JSON.stringify({
    messages: payload.messages,
    tools: payload.tools,
  });
  return createHash("sha256").update(compactJson).digest("hex");
}

type PreparedTurnRecord = {
  headerToken: string | undefined;
  ambiguousHeaderTokens: ReadonlySet<string>;
  ambiguityMessage: string | undefined;
  estimatedPayloadHash: string;
  admittedPayloadHash: string | undefined;
  inFlightPrimaryCount: number;
  hasAdmittedPrimary: boolean;
  hasCompletedPrimaryResponse: boolean;
};

/** Records a Magpie-issued auxiliary nonce in a bounded FIFO set. */
function _rememberAuxiliaryToken(
  options: Readonly<{ tokens: Set<string>; token: string }>,
): void {
  options.tokens.delete(options.token);
  options.tokens.add(options.token);
  if (options.tokens.size > MAX_TRACKED_AUXILIARY_TOKENS) {
    const oldest = options.tokens.values().next().value;
    if (oldest !== undefined) {
      options.tokens.delete(oldest);
    }
  }
}

/** Moves an iterable of issued nonces into `auxiliaryHeaderTokens`. */
function _retireTokensToAuxiliary(
  options: Readonly<{
    tokens: Iterable<string>;
    auxiliaryHeaderTokens: Set<string>;
  }>,
): void {
  Array.from(options.tokens).forEach((token) => {
    _rememberAuxiliaryToken({ tokens: options.auxiliaryHeaderTokens, token });
  });
}

/** Claims the primary slot on `turn` and returns its single-settle hook. */
function _claimCorrelatedPrimary(
  options: Readonly<{
    turn: PreparedTurnRecord;
    payloadHash: string;
    shouldRecomputeEstimate: boolean;
  }>,
): AttemptCorrelationResult {
  const { turn, payloadHash, shouldRecomputeEstimate } = options;
  turn.inFlightPrimaryCount += 1;
  turn.hasAdmittedPrimary = true;
  turn.admittedPayloadHash = payloadHash;
  if (shouldRecomputeEstimate) {
    turn.estimatedPayloadHash = payloadHash;
  }
  let settled = false;
  return {
    kind: "primary",
    shouldRecomputeEstimate,
    onAttemptSettled: (succeeded2xx) => {
      if (settled) {
        return;
      }
      settled = true;
      turn.inFlightPrimaryCount = Math.max(0, turn.inFlightPrimaryCount - 1);
      if (succeeded2xx) {
        turn.hasCompletedPrimaryResponse = true;
      }
    },
  };
}

/** Validates that a tagged primary token matches and is not duplicated. */
function _findTaggedPrimaryConflict(
  options: Readonly<{
    turn: Readonly<PreparedTurnRecord>;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): string | undefined {
  const { turn, input } = options;
  if (
    turn.headerToken === undefined ||
    input.correlationToken !== turn.headerToken
  ) {
    return (
      turn.ambiguityMessage ??
      "Magpie blocked a provider request with an unexpected turn correlation token."
    );
  }
  if (turn.inFlightPrimaryCount > 0 || turn.hasCompletedPrimaryResponse) {
    return "Magpie blocked an ambiguous duplicate primary provider request.";
  }
  if (
    turn.hasAdmittedPrimary &&
    turn.admittedPayloadHash !== input.payloadHash
  ) {
    return "Magpie blocked a retried primary provider request whose payload changed unexpectedly.";
  }
  return undefined;
}

/** Correlates a physical attempt carrying an explicit header nonce. */
function _correlateTaggedAttempt(
  options: Readonly<{
    turn: PreparedTurnRecord;
    auxiliaryHeaderTokens: ReadonlySet<string>;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): AttemptCorrelationResult {
  const { turn, auxiliaryHeaderTokens, input } = options;
  const { correlationToken } = input;
  if (
    correlationToken !== undefined &&
    auxiliaryHeaderTokens.has(correlationToken)
  ) {
    return { kind: "auxiliary" };
  }
  if (
    correlationToken !== undefined &&
    turn.ambiguousHeaderTokens.has(correlationToken)
  ) {
    return {
      kind: "reject-ambiguous",
      message: turn.ambiguityMessage ?? MULTIPLE_PENDING_HEADERS_MESSAGE,
    };
  }
  const conflict = _findTaggedPrimaryConflict({ turn, input });
  if (conflict !== undefined) {
    return { kind: "reject-ambiguous", message: conflict };
  }
  return _claimCorrelatedPrimary({
    turn,
    payloadHash: input.payloadHash,
    shouldRecomputeEstimate: input.payloadHash !== turn.estimatedPayloadHash,
  });
}

/** Correlates a physical attempt that arrived without a correlation header. */
function _correlateHeaderlessAttempt(
  turn: Readonly<PreparedTurnRecord>,
): AttemptCorrelationResult {
  if (turn.headerToken === undefined) {
    return {
      kind: "reject-ambiguous",
      message:
        turn.ambiguityMessage ??
        "Magpie blocked an ambiguous overlapping provider request without turn correlation.",
    };
  }
  return { kind: "auxiliary" };
}

/** Initializes a prepared-turn record from its payload hash and nonces. */
function _createPreparedTurnRecord(
  options: Readonly<{
    headerToken: string | undefined;
    ambiguousHeaderTokens: ReadonlySet<string>;
    ambiguityMessage: string | undefined;
    payloadHash: string;
  }>,
): PreparedTurnRecord {
  return {
    headerToken: options.headerToken,
    ambiguousHeaderTokens: options.ambiguousHeaderTokens,
    ambiguityMessage: options.ambiguityMessage,
    estimatedPayloadHash: options.payloadHash,
    admittedPayloadHash: undefined,
    inFlightPrimaryCount: 0,
    hasAdmittedPrimary: false,
    hasCompletedPrimaryResponse: false,
  };
}

type TurnCorrelatorState = {
  pendingHeaderTokens: string[];
  hasPendingHeaderOverflow: boolean;
  auxiliaryHeaderTokens: Set<string>;
  preparedTurn: PreparedTurnRecord | undefined;
};

/** Retires all pending nonces in `state` into auxiliary tracking. */
function _retirePendingHeadersInState(state: TurnCorrelatorState): void {
  _retireTokensToAuxiliary({
    tokens: state.pendingHeaderTokens.splice(0),
    auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
  });
  state.hasPendingHeaderOverflow = false;
}

/** Claims a single pending nonce or fails closed on ambiguous overlap. */
function _claimPendingPrimaryTokens(state: TurnCorrelatorState): {
  headerToken: string | undefined;
  ambiguousHeaderTokens: Set<string>;
  ambiguityMessage: string | undefined;
} {
  const pending = state.pendingHeaderTokens.splice(0);
  if (state.hasPendingHeaderOverflow) {
    return {
      headerToken: undefined,
      ambiguousHeaderTokens: new Set(pending),
      ambiguityMessage: PENDING_HEADER_OVERFLOW_MESSAGE,
    };
  }
  if (pending.length === 1) {
    return {
      headerToken: pending[0],
      ambiguousHeaderTokens: new Set(),
      ambiguityMessage: undefined,
    };
  }
  return {
    headerToken: undefined,
    ambiguousHeaderTokens: new Set(pending),
    ambiguityMessage:
      pending.length > 1 ? MULTIPLE_PENDING_HEADERS_MESSAGE : undefined,
  };
}

/** Retires a pending nonce only when its own tagged unbound fetch runs. */
function _consumeUnboundPendingToken(
  options: Readonly<{
    state: TurnCorrelatorState;
    correlationToken: string | undefined;
  }>,
): void {
  const { state, correlationToken } = options;
  if (correlationToken === undefined) {
    return;
  }
  const index = state.pendingHeaderTokens.indexOf(correlationToken);
  if (index !== -1) {
    state.pendingHeaderTokens.splice(index, 1);
    _rememberAuxiliaryToken({
      tokens: state.auxiliaryHeaderTokens,
      token: correlationToken,
    });
  }
}

/** Records a newly issued header nonce into auxiliary or pending storage. */
function _recordIssuedHeaderToken(
  options: Readonly<{ state: TurnCorrelatorState; token: string }>,
): void {
  const { state, token } = options;
  if (state.preparedTurn !== undefined) {
    _rememberAuxiliaryToken({ tokens: state.auxiliaryHeaderTokens, token });
    return;
  }
  state.pendingHeaderTokens.push(token);
  if (state.pendingHeaderTokens.length > MAX_TRACKED_AUXILIARY_TOKENS) {
    state.pendingHeaderTokens.shift();
    state.hasPendingHeaderOverflow = true;
  }
}

/** Routes one physical correlation lookup against `preparedTurn` state. */
function _correlateWithState(
  options: Readonly<{
    state: TurnCorrelatorState;
    input: Readonly<CorrelateAttemptInput>;
  }>,
): AttemptCorrelationResult {
  const { state, input } = options;
  if (state.preparedTurn === undefined) {
    _consumeUnboundPendingToken({
      state,
      correlationToken: input.correlationToken,
    });
    return { kind: "auxiliary" };
  }
  return input.correlationToken !== undefined
    ? _correlateTaggedAttempt({
        turn: state.preparedTurn,
        auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
        input,
      })
    : _correlateHeaderlessAttempt(state.preparedTurn);
}

/** Begins tracking a prepared turn inside `state` using pending nonces. */
function _beginPreparedTurnInState(
  options: Readonly<{
    state: TurnCorrelatorState;
    payload: Readonly<{
      messages: readonly unknown[];
      tools?: readonly unknown[];
    }>;
  }>,
): void {
  if (options.state.preparedTurn !== undefined) {
    _retireTokensToAuxiliary({
      tokens: options.state.preparedTurn.ambiguousHeaderTokens,
      auxiliaryHeaderTokens: options.state.auxiliaryHeaderTokens,
    });
  }
  const claimed = _claimPendingPrimaryTokens(options.state);
  options.state.preparedTurn = _createPreparedTurnRecord({
    headerToken: claimed.headerToken,
    ambiguousHeaderTokens: claimed.ambiguousHeaderTokens,
    ambiguityMessage: claimed.ambiguityMessage,
    payloadHash: hashChatPayload(options.payload),
  });
}

/** Returns true when a request belongs to or overlaps the prepared turn. */
function _matchesPreparedTurnInState(
  options: Readonly<{
    state: Readonly<TurnCorrelatorState>;
    correlationToken: string | undefined;
  }>,
): boolean {
  const { preparedTurn, auxiliaryHeaderTokens } = options.state;
  if (preparedTurn === undefined) {
    return false;
  }
  if (options.correlationToken !== undefined) {
    return !auxiliaryHeaderTokens.has(options.correlationToken);
  }
  return preparedTurn.headerToken === undefined;
}

/** Clears the active prepared turn and retires unused nonces to auxiliary. */
function _clearCorrelatorState(state: TurnCorrelatorState): void {
  if (state.preparedTurn !== undefined) {
    _retireTokensToAuxiliary({
      tokens: state.preparedTurn.ambiguousHeaderTokens,
      auxiliaryHeaderTokens: state.auxiliaryHeaderTokens,
    });
  }
  state.preparedTurn = undefined;
  _retirePendingHeadersInState(state);
}

/**
 * Creates the single production turn correlator used by `bindSession` and
 * correlation tests to distinguish primary turns, retries, and auxiliary calls.
 */
export function createTurnCorrelator(): TurnCorrelator {
  const state: TurnCorrelatorState = {
    pendingHeaderTokens: [],
    hasPendingHeaderOverflow: false,
    auxiliaryHeaderTokens: new Set<string>(),
    preparedTurn: undefined,
  };

  return {
    recordHeaderToken: (token) => {
      _recordIssuedHeaderToken({ state, token });
    },
    recordAuxiliaryHeaderToken: (token) => {
      _rememberAuxiliaryToken({ tokens: state.auxiliaryHeaderTokens, token });
    },
    beginPreparedTurn: (payload) => {
      _beginPreparedTurnInState({ state, payload });
    },
    correlate: (input) => {
      return _correlateWithState({ state, input });
    },
    hasConfirmedPrimaryResponse: () => {
      return state.preparedTurn?.hasCompletedPrimaryResponse === true;
    },
    isPrepared: () => {
      return state.preparedTurn !== undefined;
    },
    matchesPreparedTurn: (correlationToken) => {
      return _matchesPreparedTurnInState({ state, correlationToken });
    },
    getPreparedAmbiguity: () => {
      return state.preparedTurn?.ambiguityMessage;
    },
    clearPendingHeader: () => {
      _retirePendingHeadersInState(state);
    },
    clear: () => {
      _clearCorrelatorState(state);
    },
  };
}

/** Classifies a physical provider fetch as primary, auxiliary, or ambiguous. */
function _correlatePhysicalAttempt(
  options: Readonly<{
    state: Readonly<TransportState>;
    snapshot: Readonly<RequestSnapshot>;
    payload: Readonly<ParsedChatPayload>;
  }>,
): AttemptCorrelationResult {
  const { state, snapshot, payload } = options;
  if (state.options.correlateAttempt !== undefined) {
    return state.options.correlateAttempt({
      correlationToken: snapshot.correlationToken,
      payloadHash: hashChatPayload(payload),
    });
  }
  if (!state.options.session.getSnapshot().isGenerating) {
    return { kind: "auxiliary" };
  }
  return {
    kind: "primary",
    shouldRecomputeEstimate: true,
    onAttemptSettled: () => {},
  };
}

/** Aligns hook estimate from the physical payload for normal turns. */
function _prepareAccounting(
  options: Readonly<{
    state: Readonly<TransportState>;
    payload: Readonly<ParsedChatPayload>;
    shouldRecomputeEstimate: boolean;
  }>,
): void {
  if (!options.shouldRecomputeEstimate) {
    return;
  }
  options.state.options.accounting.begin({
    messages: options.payload.messages,
    tools: options.payload.tools,
  });
}

/** Drops an auxiliary reservation handle without calling `cancelAttempt`. */
function _dropAuxiliaryReservation(
  reservation: AuxiliaryReservationHandle | undefined,
): void {
  if (reservation === undefined) {
    return;
  }
  reservation.isSettled = true;
  reservation.isReserved = false;
}

/** Settles an auxiliary stream's exact reservation via cancel at most once. */
function _cancelAuxiliaryReservation(
  options: Readonly<{
    state: Readonly<TransportState>;
    reservation: AuxiliaryReservationHandle | undefined;
  }>,
): void {
  const { state, reservation } = options;
  if (reservation === undefined || reservation.isSettled) {
    return;
  }
  reservation.isSettled = true;
  if (!reservation.isReserved) {
    return;
  }
  reservation.isReserved = false;
  if (
    _isTransportActive(state) &&
    state.options.session.getFailure() === undefined
  ) {
    state.options.session.cancelAttempt(reservation.token);
  }
}

/** Completes an auxiliary stream's exact reservation token at most once. */
async function _completeAuxiliaryReservation(
  options: Readonly<{
    state: Readonly<TransportState>;
    reservation: AuxiliaryReservationHandle;
    callerSignal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { state, reservation, callerSignal } = options;
  try {
    const outcome = await state.options.session.complete({
      signal: callerSignal,
      reservationToken: reservation.token,
    });
    _dropAuxiliaryReservation(reservation);
    return outcome;
  } catch (error: unknown) {
    _cancelAuxiliaryReservation({ state, reservation });
    throw error;
  }
}

/** Builds a private forwarded `RequestInit` from the immutable snapshot. */
function _buildForwardInit(
  options: Readonly<{
    snapshot: Readonly<RequestSnapshot>;
    dispatcher: Dispatcher;
    signal: AbortSignal;
  }>,
): DispatcherFetchInit {
  const { snapshot, dispatcher, signal } = options;
  const headers = new Headers(
    snapshot.headers.map(([key, value]): [string, string] => {
      return [key, value];
    }),
  );
  return {
    ...snapshot.requestOptions,
    method: snapshot.method,
    headers,
    body: snapshot.bodyBytes.slice(),
    dispatcher,
    redirect: "manual",
    signal,
  };
}

/** Finalizes an auxiliary 2xx response that carries no readable body. */
async function _finalizeNullBodyAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Promise<Response> {
  const { state, response, reservation, callerSignal } = options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    _dropAuxiliaryReservation(reservation);
    return _createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (!_isTransportActive(state)) {
    _dropAuxiliaryReservation(reservation);
    throw new Error(
      "Magpie chat transport is no longer active for the current session.",
    );
  }
  const outcome = await _completeAuxiliaryReservation({
    state,
    reservation,
    callerSignal,
  });
  if (!outcome.ok) {
    return _createTerminalBlockResponse({
      code: outcome.failure.code ?? "runtime-blocked",
      message: outcome.failure.message,
    });
  }
  return response;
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

type AuxiliaryPassthroughOptions = {
  state: TransportState;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  reservation: AuxiliaryReservationHandle;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

type AuxiliaryStreamRuntime = {
  state: TransportState;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  reservation: AuxiliaryReservationHandle;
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
    _cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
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
  _dropAuxiliaryReservation(runtime.reservation);
  void runtime.reader.cancel("transport-inactive").catch(() => {});
  controller.error(
    new Error(
      "Magpie chat transport is no longer active for the current session.",
    ),
  );
}

/** Runs shared post-chat `session.complete()` for auxiliary SSE and EOF. */
async function _runAuxiliaryCompletion(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    cancelReaderOnFailure: boolean;
  }>,
): Promise<boolean> {
  const { runtime, controller, cancelReaderOnFailure } = options;
  runtime.detachAbort();
  if (!_isTransportActive(runtime.state)) {
    _failInactiveAuxiliaryStream({ runtime, controller });
    return false;
  }
  try {
    const outcome = await _completeAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
      callerSignal: runtime.callerSignal,
    });
    if (runtime.isSettled) {
      return false;
    }
    if (!outcome.ok) {
      runtime.isSettled = true;
      if (cancelReaderOnFailure) {
        void runtime.reader.cancel(outcome.failure.message).catch(() => {});
      }
      controller.error(new Error(outcome.failure.message));
      return false;
    }
    runtime.hasCompleted = true;
    return true;
  } catch (error: unknown) {
    if (runtime.isSettled) {
      return false;
    }
    runtime.isSettled = true;
    if (cancelReaderOnFailure) {
      void runtime.reader.cancel(error).catch(() => {});
    }
    controller.error(error);
    return false;
  }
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
  const completed = await _runAuxiliaryCompletion({
    runtime,
    controller,
    cancelReaderOnFailure: true,
  });
  if (!completed) {
    return;
  }
  if (runtime.combinedSignal.aborted) {
    _abortAuxiliaryStream(runtime);
    return;
  }
  runtime.attachAbort();
  controller.enqueue(chunkValue);
}

/** Runs EOF completion on an auxiliary 2xx stream with cancel guards. */
async function _handleAuxiliaryEof(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): Promise<void> {
  const { runtime, controller } = options;
  if (runtime.hasCompleted) {
    runtime.detachAbort();
    runtime.isSettled = true;
    controller.close();
    return;
  }
  const completed = await _runAuxiliaryCompletion({
    runtime,
    controller,
    cancelReaderOnFailure: false,
  });
  if (!completed) {
    return;
  }
  runtime.isSettled = true;
  controller.close();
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
    _cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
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
    _cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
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
    reader: options.reader,
    reservation: options.reservation,
    callerSignal: options.callerSignal,
    combinedSignal: options.combinedSignal,
    sseTracker: options.isStreamed ? _createSseDoneTracker() : undefined,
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
  return new ReadableStream<Uint8Array>(
    {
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
    },
    { highWaterMark: 0 },
  );
}

/** Releases non-2xx auxiliary responses immediately or wraps 2xx streams. */
function _wrapAuxiliaryResponse(
  options: Readonly<AuxiliaryStreamOptions>,
): Response | Promise<Response> {
  const { state, response, reservation, isStreamed } = options;
  if (!response.ok) {
    _cancelAuxiliaryReservation({ state, reservation });
    return response;
  }
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    return _finalizeNullBodyAuxiliaryResponse(options);
  }
  const passthrough = _createAuxiliaryPassthroughStream({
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

/** Classifies a fetch rejection without latching ordinary transport errors. */
function _handleForwardError(options: Readonly<ForwardErrorOptions>): Response {
  const { state, error, callerSignal, preparedRunSignal, reservation } =
    options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    _dropAuxiliaryReservation(reservation);
    return _createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (callerSignal?.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    throw _toAbortError(callerSignal.reason);
  }
  if (preparedRunSignal?.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    return _createRunAbortedResponse(preparedRunSignal.reason);
  }
  if (!_isTransportActive(state) || state.options.session.signal.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    throw _toAbortError(state.options.session.signal.reason);
  }
  if (_isRedirectError(error)) {
    _dropAuxiliaryReservation(reservation);
    return _latchAndBlock({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked a redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  _cancelAuxiliaryReservation({ state, reservation });
  throw error;
}

/** Cancels response on abort, inactive transport, or existing latch. */
function _rejectIfResponseInactiveOrLatched(
  options: Readonly<PostResponseOptions>,
): Response | undefined {
  const { state, response, callerSignal, preparedRunSignal, reservation } =
    options;
  const latched = state.options.session.getFailure();
  if (latched !== undefined) {
    _dropAuxiliaryReservation(reservation);
    _cancelResponseBody(response);
    return _createTerminalBlockResponse({
      code: latched.code ?? "runtime-blocked",
      message: latched.message,
    });
  }
  if (callerSignal?.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    _cancelResponseBody(response);
    throw _toAbortError(callerSignal.reason);
  }
  if (preparedRunSignal?.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    _cancelResponseBody(response);
    return _createRunAbortedResponse(preparedRunSignal.reason);
  }
  if (!_isTransportActive(state) || state.options.session.signal.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    _cancelResponseBody(response);
    return _checkActiveOrBlocked({ state, callerSignal });
  }
  return undefined;
}

/** Rejects aborted, stale, redirected, or lock-drifted provider responses. */
function _rejectIfResponseBlocked(
  options: Readonly<PostResponseOptions>,
): Response | undefined {
  const preCheckBlock = _rejectIfResponseInactiveOrLatched(options);
  if (preCheckBlock !== undefined) {
    return preCheckBlock;
  }
  const { state, response, reservation } = options;
  if (_isRedirectResponse(response)) {
    _dropAuxiliaryReservation(reservation);
    const blocked = _latchAndBlock({
      state,
      code: "chat-redirect-denied",
      message: `Magpie blocked an HTTP ${response.status} redirect on ${CHAT_COMPLETIONS_URL}; redirects are denied.`,
      fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
    _cancelResponseBody(response);
    return blocked;
  }
  if (!_evaluateModelLock(state.options.checkModel).ok) {
    _dropAuxiliaryReservation(reservation);
    const blocked = _latchAndBlock({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat response because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
    _cancelResponseBody(response);
    return blocked;
  }
  return undefined;
}

/** Inspects a fetched response before handing it to the SDK. */
function _finalizeProviderResponse(
  options: Readonly<PostResponseOptions>,
): Response | Promise<Response> {
  const blocked = _rejectIfResponseBlocked(options);
  if (blocked !== undefined) {
    return blocked;
  }
  return options.reservation === undefined
    ? options.response
    : _wrapAuxiliaryResponse({
        state: options.state,
        response: options.response,
        reservation: options.reservation,
        isStreamed: options.isStreamed,
        callerSignal: options.callerSignal,
        combinedSignal: options.combinedSignal,
      });
}

/** Rechecks ownership, latch, cancellation, and lock immediately pre-send. */
function _recheckImmediatelyBeforeSend(
  options: Readonly<RecheckPreSendOptions>,
): Response | undefined {
  const { state, callerSignal, preparedRunSignal, reservation } = options;
  let blocked: Response | undefined;
  try {
    blocked = _checkActiveOrBlocked({ state, callerSignal });
  } catch (error: unknown) {
    _cancelAuxiliaryReservation({ state, reservation });
    throw error;
  }
  if (blocked !== undefined) {
    _dropAuxiliaryReservation(reservation);
    return blocked;
  }
  if (preparedRunSignal?.aborted) {
    _cancelAuxiliaryReservation({ state, reservation });
    return _abortForCanceledPreparedRun({ callerSignal, preparedRunSignal });
  }
  if (!_evaluateModelLock(state.options.checkModel).ok) {
    _dropAuxiliaryReservation(reservation);
    return _latchAndBlock({
      state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Converts a latched or run-aborted `beforeAttempt` rejection cleanly. */
function _resolveBeforeAttemptError(
  options: Readonly<ResolveBeforeAttemptErrorOptions>,
): AttemptReservationResult {
  const latched = options.state.options.session.getFailure();
  if (latched !== undefined && options.callerSignal?.aborted !== true) {
    return {
      ok: false,
      response: _createTerminalBlockResponse({
        code: latched.code ?? "runtime-blocked",
        message: latched.message,
      }),
    };
  }
  if (
    options.preparedRunSignal?.aborted === true &&
    options.callerSignal?.aborted !== true
  ) {
    return {
      ok: false,
      response: _createRunAbortedResponse(options.preparedRunSignal.reason),
    };
  }
  throw options.error;
}

/** Runs `beforeAttempt()` with an explicit token for auxiliary streams. */
async function _acquireAttemptReservation(
  options: Readonly<AcquireAttemptOptions>,
): Promise<AttemptReservationResult> {
  const { state, callerSignal, preparedRunSignal, isNormalTurn } = options;
  const reservation: AuxiliaryReservationHandle | undefined = isNormalTurn
    ? undefined
    : { token: {}, isReserved: false, isSettled: false };
  const signal = _combineOptionalSignals([callerSignal, preparedRunSignal]);
  let outcome: SessionCheckOutcome;
  try {
    outcome = await state.options.session.beforeAttempt(
      reservation === undefined
        ? signal
        : { signal, reservationToken: reservation.token },
    );
  } catch (error: unknown) {
    _dropAuxiliaryReservation(reservation);
    return _resolveBeforeAttemptError({
      state,
      callerSignal,
      preparedRunSignal,
      error,
    });
  }
  if (!outcome.ok) {
    _dropAuxiliaryReservation(reservation);
    return {
      ok: false,
      response: _createTerminalBlockResponse({
        code: outcome.failure.code ?? "runtime-blocked",
        message: outcome.failure.message,
      }),
    };
  }
  if (reservation !== undefined) {
    reservation.isReserved = true;
  }
  return { ok: true, reservation };
}

/** Forwards the immutable snapshot through `baseFetch` and checks response. */
async function _forwardProviderSnapshot(
  options: Readonly<ForwardSnapshotOptions>,
): Promise<Response> {
  const { state, snapshot, callerSignal, preparedRunSignal, reservation } =
    options;
  const combinedSignal =
    _combineOptionalSignals([
      state.options.session.signal,
      callerSignal,
      preparedRunSignal,
    ]) ?? state.options.session.signal;
  let response: Response;
  try {
    response = await state.baseFetch(
      snapshot.url,
      _buildForwardInit({
        snapshot,
        dispatcher: state.options.dispatcher,
        signal: combinedSignal,
      }),
    );
  } catch (error: unknown) {
    return _handleForwardError({
      state,
      error,
      callerSignal,
      preparedRunSignal,
      reservation,
    });
  }
  return _finalizeProviderResponse({
    state,
    response,
    isStreamed: snapshot.isStreamed,
    callerSignal,
    preparedRunSignal,
    combinedSignal,
    reservation,
  });
}

/** Runs pre-attempt check, rechecks gates, sends snapshot, checks response. */
async function _executeProviderAttempt(
  options: Readonly<SendAttemptOptions>,
): Promise<Response> {
  const { state, snapshot, isNormalTurn, preparedRunSignal } = options;
  const { callerSignal } = snapshot;
  const acquired = await _acquireAttemptReservation({
    state,
    callerSignal,
    preparedRunSignal,
    isNormalTurn,
  });
  if (!acquired.ok) {
    return acquired.response;
  }
  const preSendBlock = _recheckImmediatelyBeforeSend({
    state,
    callerSignal,
    preparedRunSignal,
    reservation: acquired.reservation,
  });
  if (preSendBlock !== undefined) {
    return preSendBlock;
  }
  return _forwardProviderSnapshot({
    state,
    snapshot,
    callerSignal,
    preparedRunSignal,
    reservation: acquired.reservation,
  });
}

/** Runs a correlated primary turn while settling its slot on exit. */
async function _executePrimaryAttempt(
  options: Readonly<{
    state: TransportState;
    snapshot: Readonly<RequestSnapshot>;
    payload: Readonly<ParsedChatPayload>;
    correlation: Extract<AttemptCorrelationResult, { kind: "primary" }>;
    preparedRunSignal: AbortSignal | undefined;
  }>,
): Promise<Response> {
  const { state, snapshot, payload, correlation, preparedRunSignal } = options;
  let succeeded2xx = false;
  try {
    if (preparedRunSignal?.aborted) {
      return _abortForCanceledPreparedRun({
        callerSignal: snapshot.callerSignal,
        preparedRunSignal,
      });
    }
    _prepareAccounting({
      state,
      payload,
      shouldRecomputeEstimate: correlation.shouldRecomputeEstimate,
    });
    const response = await _executeProviderAttempt({
      state,
      snapshot,
      isNormalTurn: true,
      preparedRunSignal,
    });
    succeeded2xx = response.ok;
    return response;
  } finally {
    correlation.onAttemptSettled(succeeded2xx);
  }
}

/** Executes an admitted physical attempt using its correlation result. */
async function _executeCorrelatedAttempt(
  options: Readonly<ExecuteCorrelatedOptions>,
): Promise<Response> {
  const { state, snapshot, payload, correlation, preparedRunSignal } = options;
  if (correlation.kind === "reject-ambiguous") {
    if (preparedRunSignal?.aborted) {
      return _abortForCanceledPreparedRun({
        callerSignal: snapshot.callerSignal,
        preparedRunSignal,
      });
    }
    return _latchAndBlock({
      state,
      code: "chat-correlation-ambiguous",
      message: correlation.message,
      fix: `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.`,
    });
  }
  if (correlation.kind === "auxiliary") {
    return _executeProviderAttempt({
      state,
      snapshot,
      isNormalTurn: false,
      preparedRunSignal: undefined,
    });
  }
  return _executePrimaryAttempt({
    state,
    snapshot,
    payload,
    correlation,
    preparedRunSignal,
  });
}

/** Validates snapshot, rechecks active/abort gates, then correlates send. */
async function _validateAndExecuteProviderRequest(
  options: Readonly<ValidateAndExecuteOptions>,
): Promise<Response> {
  const { state, admission, precheckedModel, preparedRunSignal } = options;
  const validated = await _validateProviderRequest({
    state,
    admission,
    precheckedModel,
    preparedRunSignal,
  });
  if (!validated.ok) {
    return validated.response;
  }
  const postValidationBlock = _checkActiveOrBlocked({
    state,
    callerSignal: admission.callerSignal,
  });
  if (postValidationBlock !== undefined) {
    return postValidationBlock;
  }
  const activeRunSignal =
    preparedRunSignal ??
    _readPreparedRunSignal({
      state,
      correlationToken: admission.correlationToken,
    });
  if (activeRunSignal?.aborted) {
    return _abortForCanceledPreparedRun({
      callerSignal: admission.callerSignal,
      preparedRunSignal: activeRunSignal,
    });
  }
  const { snapshot, payload } = validated;
  return _executeCorrelatedAttempt({
    state,
    snapshot,
    payload,
    correlation: _correlatePhysicalAttempt({ state, snapshot, payload }),
    preparedRunSignal: activeRunSignal,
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
    return state.baseFetch(input, init);
  }
  const callerSignal = _extractCallerSignal({ input, init });
  const initialBlock = _checkActiveOrBlocked({ state, callerSignal });
  if (initialBlock !== undefined) {
    return initialBlock;
  }
  const admission = _captureAdmissionHeader({
    input,
    init,
    rawUrl,
    parsedUrl,
    callerSignal,
  });
  const preparedRunSignal = _readPreparedRunSignal({
    state,
    correlationToken: admission.correlationToken,
  });
  if (preparedRunSignal?.aborted) {
    return _abortForCanceledPreparedRun({ callerSignal, preparedRunSignal });
  }
  return _validateAndExecuteProviderRequest({
    state,
    admission,
    precheckedModel: classified.modelCheck,
    preparedRunSignal,
  });
}

type DetachedGateState = {
  baseFetch: typeof fetch;
  isSuperseded: boolean;
  onBlocked: () => Error;
  getFailure: (() => SessionFailure | undefined) | undefined;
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
async function _handleDetachedGateFetch(
  options: Readonly<{
    gateState: Readonly<DetachedGateState>;
    input: FetchInput;
    init: RequestInit | undefined;
  }>,
): Promise<Response> {
  const { gateState, input, init } = options;
  const rawUrl = _extractRawUrl(input);
  const parsedUrl = _tryParseUrl(rawUrl);
  if (!_isProviderUrlByPath({ rawUrl, parsedUrl })) {
    return await gateState.baseFetch(input, init);
  }
  if (gateState.isSuperseded) {
    const latched = gateState.getFailure?.();
    if (latched !== undefined) {
      return _createTerminalBlockResponse({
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
  return _createTerminalBlockResponse({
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
    return _handleDetachedGateFetch({ gateState, input, init });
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

/** Builds the idempotent cleanup callback for an installed wrapper. */
function _createTransportCleanup(
  options: Readonly<{
    state: TransportState;
    wrappedFetch: TaggedFetch;
    baseFetch: typeof fetch;
    onGateBlocked: (() => Error) | undefined;
  }>,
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
 * Installs Magpie's narrowly scoped provider chat transport wrapper on
 * `globalThis.fetch` and returns an idempotent cleanup function.
 *
 * Captures an immutable request snapshot at admission without mutating the
 * global Undici dispatcher or stacking over an existing Magpie wrapper.
 * Enforces exact loopback endpoint, POST, fixed model ID, lock validity,
 * per-attempt lease checks, direct dispatch, manual redirect denial, estimate
 * alignment, and request-driven auxiliary stream cleanup while delegating
 * unrelated fetches unchanged.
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
  return _createTransportCleanup({
    state,
    wrappedFetch,
    baseFetch,
    onGateBlocked: options.onGateBlocked,
  });
}
