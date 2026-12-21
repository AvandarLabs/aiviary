import type { Dispatcher } from "undici";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type {
  DecodeBodyOptions,
  HttpExchangeOptions,
  OllamaOperationKey,
  OllamaOperationSpec,
  OllamaRequestInit,
  RequestOperationOptions,
} from "./ollama.types.ts";
import {
  buildRedirectFailure,
  buildResponseTooLargeFailure,
  buildStatusFailure,
  buildTransportFailure,
  cancelBody,
  hasOversizedContentLength,
  isResponseTooLargeError,
  parseJsonPayload,
  readBodyText,
  toAbortError,
} from "./ollamaBodyHelpers.ts";
import type {
  OllamaFailureResult,
  OllamaResult,
} from "./ollamaMetadata.types.ts";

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
    await cancelBody(response);
    return buildRedirectFailure({ label });
  }
  if (!response.ok) {
    await cancelBody(response);
    return buildStatusFailure({ label, status: response.status });
  }
  if (hasOversizedContentLength({ response, maxBytes })) {
    await cancelBody(response);
    return buildResponseTooLargeFailure({ label, maxBytes });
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
  const rawText = await readBodyText({
    response: options.response,
    signal: options.combinedSignal,
    maxBytes: options.maxResponseBytes,
  });
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  if (options.deadlineSignal.aborted) {
    return buildTransportFailure({
      label: options.label,
      timeoutMs: options.timeoutMs,
      timedOut: true,
      cause: options.deadlineSignal.reason,
    });
  }
  const parsed = parseJsonPayload({ rawText, label: options.label });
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
    await cancelBody(response);
    throw toAbortError(signal.reason);
  }
  const headerFailure = await _inspectResponseHeaders({
    response,
    label: spec.label,
    maxBytes: context.maxResponseBytes,
  });
  if (signal?.aborted) {
    throw toAbortError(signal.reason);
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
export async function requestOllamaOperation<TValue>(
  options: Readonly<RequestOperationOptions<TValue>>,
): Promise<OllamaResult<TValue>> {
  const { signal, context, decode } = options;
  if (signal?.aborted) {
    throw toAbortError(signal.reason);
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
      throw toAbortError(signal.reason);
    }
    if (isResponseTooLargeError(error)) {
      return buildResponseTooLargeFailure({
        label: spec.label,
        maxBytes: context.maxResponseBytes,
        cause: error,
      });
    }
    return buildTransportFailure({
      label: spec.label,
      timeoutMs,
      timedOut: deadline.signal.aborted,
      cause: error,
    });
  } finally {
    deadline.cleanup();
  }
}
