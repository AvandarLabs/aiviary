import { Buffer } from "node:buffer";
import { Agent, Dispatcher1Wrapper } from "undici";
import type { Dispatcher } from "undici";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  decodeAcquirePayload,
  decodeConfigurationPayload,
  decodeInstalledPayload,
  decodeResidentsPayload,
} from "./metadata.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
} from "./metadata.ts";

export type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
};

/** Default per-operation deadlines in milliseconds. */
export const OLLAMA_DEADLINES = Object.freeze({
  tagsMs: 3000,
  showMs: 3000,
  psMs: 3000,
  generateMs: 60000,
} as const);

/** Default maximum allowed response body size in bytes (16 MiB). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const RESPONSE_TOO_LARGE_ERROR_NAME = "ResponseTooLargeError" as const;
const UNSIGNED_INT_PATTERN = /^\d+$/;

/** Deadline configuration in milliseconds for each Ollama control request. */
export type OllamaDeadlines = {
  tagsMs: number;
  showMs: number;
  psMs: number;
  generateMs: number;
};

/** Disposable deadline signal handle for bounding an Ollama HTTP request. */
export type DeadlineSignalHandle = {
  signal: AbortSignal;
  cleanup: () => void;
};

/** Factory creating a deadline signal for a timeout in milliseconds. */
export type CreateDeadlineSignal = (timeoutMs: number) => DeadlineSignalHandle;

/** Fetch request options carrying an explicit direct Undici dispatcher. */
export type OllamaRequestInit = Omit<RequestInit, "dispatcher"> & {
  dispatcher?: Dispatcher;
};

/** Fetch function signature accepted by `createOllama`. */
export type OllamaFetcher = (
  input: string | URL | Request,
  init?: OllamaRequestInit,
) => Promise<Response>;

/** Options for constructing a bounded direct Ollama adapter. */
export type CreateOllamaOptions = {
  /** Fetch implementation; defaults to `globalThis.fetch`. */
  fetcher?: typeof fetch | OllamaFetcher;
  /**
   * Direct dispatcher attached to every request. When omitted, `createOllama`
   * creates a private direct dispatcher closed by `ollama.close()`.
   */
  dispatcher?: Dispatcher;
  /** Optional per-operation deadline overrides (primarily for testing). */
  deadlines?: Readonly<Partial<OllamaDeadlines>>;
  /** Optional deadline factory (primarily for deterministic timeout tests). */
  createDeadlineSignal?: CreateDeadlineSignal;
  /** Optional response body byte limit override (defaults to 16 MiB). */
  maxResponseBytes?: number;
};

/** Bounded direct loopback adapter for Magpie's four Ollama endpoints. */
export type OllamaClient = {
  /** Inspects `GET /api/tags` and returns validated installed bytes. */
  installed: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<InstalledObservation>>;
  /** Inspects `POST /api/show` and verifies Magpie's prescribed build. */
  configuration: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<ConfigurationObservation>>;
  /** Inspects `GET /api/ps` and returns the target and foreign inventory. */
  residents: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<ResidentsObservation>>;
  /** Sends the finite `POST /api/generate` load and validates completion. */
  acquire: (signal?: AbortSignal) => Promise<OllamaResult<AcquireObservation>>;
  /** Closes the private direct dispatcher when owned by this adapter. */
  close: () => Promise<void>;
};

type OllamaOperationKey = "tags" | "show" | "ps" | "generate";

type OllamaOperationSpec = {
  method: "GET" | "POST";
  path: "/api/tags" | "/api/show" | "/api/ps" | "/api/generate";
  label: string;
  deadlineKey: keyof OllamaDeadlines;
  body?: string;
};

type OllamaFailureResult = {
  ok: false;
  failure: OllamaFailure;
  cause?: unknown;
};

type OllamaRequestContext = {
  fetcher: OllamaFetcher;
  dispatcher: Dispatcher;
  deadlines: Readonly<OllamaDeadlines>;
  createDeadlineSignal: CreateDeadlineSignal;
  maxResponseBytes: number;
};

type RequestOperationOptions<TValue> = {
  operationKey: OllamaOperationKey;
  signal: AbortSignal | undefined;
  context: Readonly<OllamaRequestContext>;
  decode: (payload: unknown) => OllamaResult<TValue>;
};

type TransportFailureOptions = {
  label: string;
  timeoutMs: number;
  timedOut: boolean;
  cause: unknown;
};

type DecodeBodyOptions<TValue> = {
  response: Response;
  label: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal: AbortSignal | undefined;
  deadlineSignal: AbortSignal;
  combinedSignal: AbortSignal;
  decode: (payload: unknown) => OllamaResult<TValue>;
};

type HttpExchangeOptions<TValue> = {
  spec: Readonly<OllamaOperationSpec>;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  deadlineSignal: AbortSignal;
  combinedSignal: AbortSignal;
  context: Readonly<OllamaRequestContext>;
  decode: (payload: unknown) => OllamaResult<TValue>;
};

const OLLAMA_OPERATIONS: Readonly<
  Record<OllamaOperationKey, Readonly<OllamaOperationSpec>>
> = Object.freeze({
  tags: Object.freeze({
    method: "GET",
    path: "/api/tags",
    label: "GET /api/tags",
    deadlineKey: "tagsMs",
  }),
  show: Object.freeze({
    method: "POST",
    path: "/api/show",
    label: "POST /api/show",
    deadlineKey: "showMs",
    body: JSON.stringify({ model: MAGPIE_MODEL.id }),
  }),
  ps: Object.freeze({
    method: "GET",
    path: "/api/ps",
    label: "GET /api/ps",
    deadlineKey: "psMs",
  }),
  generate: Object.freeze({
    method: "POST",
    path: "/api/generate",
    label: "POST /api/generate",
    deadlineKey: "generateMs",
    body: JSON.stringify({
      model: MAGPIE_MODEL.id,
      stream: false,
      keep_alive: "10m",
    }),
  }),
});

/**
 * Creates a direct Undici dispatcher without proxy discovery or process-global
 * dispatcher changes.
 *
 * Wraps `new Agent()` in `Dispatcher1Wrapper` so it works identically with
 * both Node 24's built-in fetch (Undici v7) and Undici v8's fetch.
 */
export function createDirectDispatcher(): Dispatcher {
  return new Dispatcher1Wrapper(new Agent());
}

/** Normalizes an abort reason into an `Error` instance for propagation. */
function _toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const abortError = new Error("Ollama request aborted.", { cause: reason });
  abortError.name = "AbortError";
  return abortError;
}

/** Creates a typed sentinel error for responses exceeding the byte limit. */
function _createResponseTooLargeError(maxBytes: number): Error {
  const error = new Error(
    `Ollama response exceeded maximum size of ${maxBytes} bytes.`,
  );
  error.name = RESPONSE_TOO_LARGE_ERROR_NAME;
  return error;
}

/** Returns true when `error` indicates a response exceeded the byte limit. */
function _isResponseTooLargeError(error: unknown): boolean {
  return error instanceof Error && error.name === RESPONSE_TOO_LARGE_ERROR_NAME;
}

/** Returns true when a fetch rejection indicates a denied HTTP redirect. */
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

/** Creates an unreferenced timer deadline cleaned up once settled. */
function _createDefaultDeadlineSignal(timeoutMs: number): DeadlineSignalHandle {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const timeoutError = new Error(
      `Ollama request timed out after ${timeoutMs} ms.`,
    );
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
    },
  };
}

/** Cancels an unread response stream, ignoring secondary cleanup errors. */
async function _cancelBody(response: Response): Promise<void> {
  try {
    if (response.body !== null && !response.bodyUsed) {
      await response.body.cancel();
    }
  } catch {
    // Ignore cleanup errors on already-closed or aborted streams.
  }
}

/** Returns true when `content-length` already exceeds `maxBytes`. */
function _hasOversizedContentLength(
  options: Readonly<{
    response: Response;
    maxBytes: number;
  }>,
): boolean {
  const rawHeader = options.response.headers?.get("content-length");
  if (rawHeader === null || rawHeader === undefined) {
    return false;
  }
  const trimmed = rawHeader.trim();
  if (!UNSIGNED_INT_PATTERN.test(trimmed)) {
    return false;
  }
  const declaredBytes = Number(trimmed);
  return (
    !Number.isSafeInteger(declaredBytes) || declaredBytes > options.maxBytes
  );
}

/** Reads text via `response.text()` while guarding abort and byte limits. */
async function _readFallbackBodyText(
  options: Readonly<{
    response: Response;
    signal: AbortSignal;
    maxBytes: number;
  }>,
): Promise<string> {
  const { response, signal, maxBytes } = options;
  const text = await new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      void _cancelBody(response);
      reject(_toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response
      .text()
      .then((value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      })
      .catch((error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
  });
  if (signal.aborted) {
    throw _toAbortError(signal.reason);
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw _createResponseTooLargeError(maxBytes);
  }
  return text;
}

/** Reads a bounded UTF-8 body via `pipeTo` with native cancellation. */
async function _readBodyText(
  options: Readonly<{
    response: Response;
    signal: AbortSignal;
    maxBytes: number;
  }>,
): Promise<string> {
  const { response, signal, maxBytes } = options;
  if (signal.aborted) {
    await _cancelBody(response);
    throw _toAbortError(signal.reason);
  }
  if (response.body === null) {
    return "";
  }
  if (typeof response.body.pipeTo !== "function") {
    return await _readFallbackBodyText(options);
  }
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        throw _createResponseTooLargeError(maxBytes);
      }
      chunks.push(decoder.decode(chunk, { stream: true }));
    },
    close() {
      chunks.push(decoder.decode());
    },
  });
  await response.body.pipeTo(sink, { signal });
  return chunks.join("");
}

/** Builds a redirect-denied failure without echoing server redirect targets. */
function _buildRedirectFailure(
  options: Readonly<{
    label: string;
    cause?: unknown;
  }>,
): OllamaFailureResult {
  const failure = {
    available: false as const,
    message: `Ollama returned a redirect during ${options.label} at ${MAGPIE_MODEL.origin}; redirects are denied.`,
    fix: `Connect directly to ${MAGPIE_MODEL.origin} without redirects, check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then retry Magpie.`,
  };
  return options.cause === undefined
    ? { ok: false, failure }
    : { ok: false, failure, cause: options.cause };
}

/** Builds a non-2xx HTTP status failure without echoing any response body. */
function _buildStatusFailure(
  options: Readonly<{
    label: string;
    status: number;
  }>,
): OllamaFailureResult {
  return {
    ok: false,
    failure: {
      available: false,
      message: `Ollama returned HTTP ${options.status} during ${options.label} at ${MAGPIE_MODEL.origin}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then retry Magpie.`,
    },
  };
}

/** Builds an oversized-body failure without echoing any response bytes. */
function _buildResponseTooLargeFailure(
  options: Readonly<{
    label: string;
    maxBytes: number;
    cause?: unknown;
  }>,
): OllamaFailureResult {
  const failure = {
    available: false as const,
    message: `Ollama response exceeded ${options.maxBytes} bytes during ${options.label} at ${MAGPIE_MODEL.origin}.`,
    fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then retry Magpie.`,
  };
  return options.cause === undefined
    ? { ok: false, failure }
    : { ok: false, failure, cause: options.cause };
}

/** Builds a timeout or connection failure while preserving internal cause. */
function _buildTransportFailure(
  options: Readonly<TransportFailureOptions>,
): OllamaFailureResult {
  if (options.timedOut) {
    return {
      ok: false,
      failure: {
        available: false,
        message: `Ollama timed out after ${options.timeoutMs} ms during ${options.label} at ${MAGPIE_MODEL.origin}.`,
        fix: "Ensure the local server is running with `ollama serve`, then retry Magpie.",
      },
      cause: options.cause,
    };
  }
  if (_isRedirectError(options.cause)) {
    return _buildRedirectFailure({
      label: options.label,
      cause: options.cause,
    });
  }
  return {
    ok: false,
    failure: {
      available: false,
      message: `Ollama did not respond during ${options.label} at ${MAGPIE_MODEL.origin}.`,
      fix: "Start the local server with `ollama serve`, then retry Magpie.",
    },
    cause: options.cause,
  };
}

/** Parses JSON response text without leaking raw bodies in failure copy. */
function _parseJsonPayload(
  options: Readonly<{
    rawText: string;
    label: string;
  }>,
): OllamaResult<unknown> {
  try {
    return { ok: true, value: JSON.parse(options.rawText) as unknown };
  } catch (error: unknown) {
    return {
      ok: false,
      failure: {
        available: false,
        message: `Ollama returned invalid JSON during ${options.label} at ${MAGPIE_MODEL.origin}.`,
        fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then retry Magpie.`,
      },
      cause: error,
    };
  }
}

/** Rejects redirects, non-2xx status, and oversized content-length headers. */
async function _inspectResponseHeaders(
  options: Readonly<{
    response: Response;
    label: string;
    maxBytes: number;
  }>,
): Promise<OllamaFailureResult | undefined> {
  const { response, label, maxBytes } = options;
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    await _cancelBody(response);
    return _buildRedirectFailure({ label });
  }
  if (!response.ok) {
    await _cancelBody(response);
    return _buildStatusFailure({ label, status: response.status });
  }
  if (_hasOversizedContentLength({ response, maxBytes })) {
    await _cancelBody(response);
    return _buildResponseTooLargeFailure({ label, maxBytes });
  }
  return undefined;
}

/** Builds the strict fetch init object for one fixed Ollama operation. */
function _buildFetchInit(
  options: Readonly<{
    spec: Readonly<OllamaOperationSpec>;
    dispatcher: Dispatcher;
    signal: AbortSignal;
  }>,
): OllamaRequestInit {
  const { spec, dispatcher, signal } = options;
  if (spec.body === undefined) {
    return { method: spec.method, redirect: "error", dispatcher, signal };
  }
  return {
    method: spec.method,
    headers: { "content-type": "application/json" },
    body: spec.body,
    redirect: "error",
    dispatcher,
    signal,
  };
}

/** Reads, checks, parses, and validates an accepted HTTP 2xx JSON body. */
async function _decodeResponseBody<TValue>(
  options: Readonly<DecodeBodyOptions<TValue>>,
): Promise<OllamaResult<TValue>> {
  const rawText = await _readBodyText({
    response: options.response,
    signal: options.combinedSignal,
    maxBytes: options.maxResponseBytes,
  });
  if (options.signal?.aborted) {
    throw _toAbortError(options.signal.reason);
  }
  if (options.deadlineSignal.aborted) {
    return _buildTransportFailure({
      label: options.label,
      timeoutMs: options.timeoutMs,
      timedOut: true,
      cause: options.deadlineSignal.reason,
    });
  }
  const parsed = _parseJsonPayload({ rawText, label: options.label });
  return parsed.ok ? options.decode(parsed.value) : parsed;
}

/** Performs the bounded fetch, status validation, and JSON decoding. */
async function _executeHttpExchange<TValue>(
  options: Readonly<HttpExchangeOptions<TValue>>,
): Promise<OllamaResult<TValue>> {
  const { spec, context, combinedSignal, signal } = options;
  const response = await context.fetcher(
    `${MAGPIE_MODEL.origin}${spec.path}`,
    _buildFetchInit({
      spec,
      dispatcher: context.dispatcher,
      signal: combinedSignal,
    }),
  );
  if (signal?.aborted) {
    await _cancelBody(response);
    throw _toAbortError(signal.reason);
  }
  const headerFailure = await _inspectResponseHeaders({
    response,
    label: spec.label,
    maxBytes: context.maxResponseBytes,
  });
  if (signal?.aborted) {
    throw _toAbortError(signal.reason);
  }
  if (headerFailure !== undefined) {
    return headerFailure;
  }
  return await _decodeResponseBody({
    response,
    label: spec.label,
    timeoutMs: options.timeoutMs,
    maxResponseBytes: context.maxResponseBytes,
    signal,
    deadlineSignal: options.deadlineSignal,
    combinedSignal,
    decode: options.decode,
  });
}

/** Executes one of the four bounded loopback operations and decodes JSON. */
async function _requestOperation<TValue>(
  options: Readonly<RequestOperationOptions<TValue>>,
): Promise<OllamaResult<TValue>> {
  const { signal, context, decode } = options;
  if (signal?.aborted) {
    throw _toAbortError(signal.reason);
  }
  const spec = OLLAMA_OPERATIONS[options.operationKey];
  const timeoutMs = context.deadlines[spec.deadlineKey];
  const deadline = context.createDeadlineSignal(timeoutMs);
  const combinedSignal = AbortSignal.any(
    signal === undefined ? [deadline.signal] : [signal, deadline.signal],
  );
  try {
    return await _executeHttpExchange({
      spec,
      timeoutMs,
      signal,
      deadlineSignal: deadline.signal,
      combinedSignal,
      context,
      decode,
    });
  } catch (error: unknown) {
    if (signal?.aborted) {
      throw _toAbortError(signal.reason);
    }
    if (_isResponseTooLargeError(error)) {
      return _buildResponseTooLargeFailure({
        label: spec.label,
        maxBytes: context.maxResponseBytes,
        cause: error,
      });
    }
    return _buildTransportFailure({
      label: spec.label,
      timeoutMs,
      timedOut: deadline.signal.aborted,
      cause: error,
    });
  } finally {
    deadline.cleanup();
  }
}

/** Resolves deadlines with safe defaults for any omitted operation timeout. */
function _resolveDeadlines(
  overrides: Readonly<Partial<OllamaDeadlines>> | undefined,
): OllamaDeadlines {
  return {
    tagsMs: overrides?.tagsMs ?? OLLAMA_DEADLINES.tagsMs,
    showMs: overrides?.showMs ?? OLLAMA_DEADLINES.showMs,
    psMs: overrides?.psMs ?? OLLAMA_DEADLINES.psMs,
    generateMs: overrides?.generateMs ?? OLLAMA_DEADLINES.generateMs,
  };
}

/** Resolves a positive safe byte limit, defaulting to `MAX_RESPONSE_BYTES`. */
function _resolveMaxResponseBytes(value: number | undefined): number {
  if (value === undefined) {
    return MAX_RESPONSE_BYTES;
  }
  return Number.isSafeInteger(value) && value > 0 ? value : MAX_RESPONSE_BYTES;
}

/** Adapts `globalThis.fetch` or an injected fetcher to `OllamaFetcher`. */
function _resolveFetcher(
  fetcher: typeof fetch | OllamaFetcher | undefined,
): OllamaFetcher {
  const target = fetcher ?? globalThis.fetch;
  return (input, init) => {
    return target(input, init as RequestInit);
  };
}

/** Binds one fixed Ollama operation key and decoder to a request context. */
function _bindOperation<TValue>(
  options: Readonly<{
    operationKey: OllamaOperationKey;
    context: Readonly<OllamaRequestContext>;
    decode: (payload: unknown) => OllamaResult<TValue>;
  }>,
): (signal?: AbortSignal) => Promise<OllamaResult<TValue>> {
  return (signal) => {
    return _requestOperation({
      operationKey: options.operationKey,
      signal,
      context: options.context,
      decode: options.decode,
    });
  };
}

/**
 * Creates Magpie's bounded direct loopback Ollama observation adapter.
 *
 * Uses an explicit direct Undici dispatcher without proxy discovery or global
 * dispatcher mutations, denies redirects, bounds every request and body read,
 * propagates owner aborts separately, and validates all untrusted JSON with
 * Zod before returning typed observations.
 */
export function createOllama(
  options: Readonly<CreateOllamaOptions> = {},
): OllamaClient {
  const ownsDispatcher = options.dispatcher === undefined;
  const dispatcher = options.dispatcher ?? createDirectDispatcher();
  const context = {
    fetcher: _resolveFetcher(options.fetcher),
    dispatcher,
    deadlines: _resolveDeadlines(options.deadlines),
    createDeadlineSignal:
      options.createDeadlineSignal ?? _createDefaultDeadlineSignal,
    maxResponseBytes: _resolveMaxResponseBytes(options.maxResponseBytes),
  };
  let closePromise: Promise<void> | undefined;

  return {
    installed: _bindOperation({
      operationKey: "tags",
      context,
      decode: decodeInstalledPayload,
    }),
    configuration: _bindOperation({
      operationKey: "show",
      context,
      decode: decodeConfigurationPayload,
    }),
    residents: _bindOperation({
      operationKey: "ps",
      context,
      decode: decodeResidentsPayload,
    }),
    acquire: _bindOperation({
      operationKey: "generate",
      context,
      decode: decodeAcquirePayload,
    }),
    close: () => {
      if (!ownsDispatcher) {
        return Promise.resolve();
      }
      closePromise ??= dispatcher.close();
      return closePromise;
    },
  };
}
