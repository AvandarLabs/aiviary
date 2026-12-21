import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  CHAT_COMPLETIONS_URL,
  LOOPBACK_OLLAMA_HOSTS,
} from "./chatTransport.constants.ts";
import type { ChatModelCheckResult } from "./chatTransport.types.ts";
import type {
  FetchInput,
  NormalizedModelCheck,
  TransportState,
} from "./chatTransportInternal.types.ts";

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

/** Returns true when `pathname` targets an OpenAI chat completions path. */
function _isChatCompletionsPath(pathname: string): boolean {
  const lowered = pathname.toLowerCase();
  return (
    lowered === "/chat/completions" ||
    lowered.endsWith("/chat/completions") ||
    lowered.endsWith("/chat/completions/")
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
  const drifted = tryParseUrl(options.driftedBaseUrl);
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

/** Returns true when `input` is a Fetch `Request`-like object. */
export function isRequestLike(input: FetchInput): input is Request {
  if (typeof input !== "object" || input === null || input instanceof URL) {
    return false;
  }
  const candidate = input as Partial<Request>;
  return (
    typeof candidate.url === "string" && typeof candidate.clone === "function"
  );
}

/** Extracts the raw target URL string from string, URL, or Request input. */
export function extractRawUrl(input: FetchInput): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/** Parses `rawUrl` as an absolute URL or returns `undefined`. */
export function tryParseUrl(rawUrl: string): URL | undefined {
  try {
    return new URL(rawUrl);
  } catch {
    return undefined;
  }
}

/** Extracts the normalized uppercase HTTP method from `(input, init)`. */
export function extractMethod(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): string {
  const rawMethod =
    options.init?.method ??
    (isRequestLike(options.input) ? options.input.method : "GET");
  return rawMethod.toUpperCase();
}

/** Extracts the caller's `AbortSignal` from `init` or `Request`. */
export function extractCallerSignal(
  options: Readonly<{ input: FetchInput; init: RequestInit | undefined }>,
): AbortSignal | undefined {
  if (options.init?.signal === null) {
    return undefined;
  }
  if (options.init?.signal !== undefined) {
    return options.init.signal;
  }
  return isRequestLike(options.input) ? options.input.signal : undefined;
}

/** Normalizes an abort reason into an `Error` instance for propagation. */
export function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("Magpie chat request aborted.", { cause: reason });
  error.name = "AbortError";
  return error;
}

/** Returns true when a thrown fetch error represents a denied redirect. */
export function isRedirectError(error: unknown): boolean {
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
export function isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

/** Starts cancelling an unread response body without blocking callers. */
export function cancelResponseBody(response: Response): void {
  try {
    if (response.body !== null && !response.bodyUsed) {
      void response.body.cancel().catch(() => {});
    }
  } catch {
    // Ignore cleanup errors on already-closed, locked, or aborted streams.
  }
}

/** Evaluates `checkModel()` fail-closed if the lock callback throws. */
export function evaluateModelLock(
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
export function isTransportActive(state: Readonly<TransportState>): boolean {
  return !state.isDisposed && state.options.session.isCurrent();
}

/** Returns true when `rawUrl` targets a provider endpoint by path or port. */
export function isProviderUrlByPath(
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

/** Classifies whether `(rawUrl, parsedUrl)` is a guarded provider call. */
export function classifyProviderRequest(
  options: Readonly<{
    state: Readonly<TransportState>;
    rawUrl: string;
    parsedUrl: URL | undefined;
  }>,
): { isProvider: boolean; modelCheck: NormalizedModelCheck | undefined } {
  if (
    isProviderUrlByPath({
      rawUrl: options.rawUrl,
      parsedUrl: options.parsedUrl,
    })
  ) {
    return { isProvider: true, modelCheck: undefined };
  }
  if (!isTransportActive(options.state)) {
    return { isProvider: false, modelCheck: undefined };
  }
  const modelCheck = evaluateModelLock(options.state.options.checkModel);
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

/** Validates that the provider target matches `CHAT_COMPLETIONS_URL` only. */
export function describeUrlViolation(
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
