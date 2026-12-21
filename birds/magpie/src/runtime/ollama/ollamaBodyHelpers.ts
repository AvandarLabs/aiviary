import { Buffer } from "node:buffer";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type {
  DeadlineSignalHandle,
  TransportFailureOptions,
} from "./ollama.types.ts";
import type {
  OllamaFailureResult,
  OllamaResult,
} from "./ollamaMetadata.types.ts";

const RESPONSE_TOO_LARGE_ERROR_NAME = "ResponseTooLargeError" as const;
const UNSIGNED_INT_PATTERN = /^\d+$/;

/** Creates a typed sentinel error for responses exceeding the byte limit. */
function _createResponseTooLargeError(maxBytes: number): Error {
  const error = new Error(
    `Ollama response exceeded maximum size of ${maxBytes} bytes.`,
  );
  error.name = RESPONSE_TOO_LARGE_ERROR_NAME;
  return error;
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
      void cancelBody(response);
      reject(toAbortError(signal.reason));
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
    throw toAbortError(signal.reason);
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw _createResponseTooLargeError(maxBytes);
  }
  return text;
}

/** Normalizes an abort reason into an `Error` instance for propagation. */
export function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const abortError = new Error("Ollama request aborted.", { cause: reason });
  abortError.name = "AbortError";
  return abortError;
}

/** Returns true when `error` indicates a response exceeded the byte limit. */
export function isResponseTooLargeError(error: unknown): boolean {
  return error instanceof Error && error.name === RESPONSE_TOO_LARGE_ERROR_NAME;
}

/** Creates an unreferenced timer deadline cleaned up once settled. */
export function createDefaultDeadlineSignal(
  timeoutMs: number,
): DeadlineSignalHandle {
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
export async function cancelBody(response: Response): Promise<void> {
  try {
    if (response.body !== null && !response.bodyUsed) {
      await response.body.cancel();
    }
  } catch {
    // Ignore cleanup errors on already-closed or aborted streams.
  }
}

/** Returns true when `content-length` already exceeds `maxBytes`. */
export function hasOversizedContentLength(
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

/** Reads a bounded UTF-8 body via `pipeTo` with native cancellation. */
export async function readBodyText(
  options: Readonly<{
    response: Response;
    signal: AbortSignal;
    maxBytes: number;
  }>,
): Promise<string> {
  const { response, signal, maxBytes } = options;
  if (signal.aborted) {
    await cancelBody(response);
    throw toAbortError(signal.reason);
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
export function buildRedirectFailure(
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
export function buildStatusFailure(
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
export function buildResponseTooLargeFailure(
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
export function buildTransportFailure(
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
    return buildRedirectFailure({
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
export function parseJsonPayload(
  options: Readonly<{
    rawText: string;
    label: string;
  }>,
): OllamaResult<unknown> {
  try {
    return { ok: true, value: JSON.parse(options.rawText) };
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
