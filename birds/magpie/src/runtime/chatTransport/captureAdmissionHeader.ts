import { MAGPIE_TURN_CORRELATION_HEADER } from "./chatTransport.constants.ts";
import type {
  CaptureAdmissionHeaderOptions,
  CapturedAdmissionHeader,
  CapturedBodySource,
  CapturedRequestOptions,
  FetchInput,
} from "./chatTransportInternal.types.ts";
import { extractMethod, isRequestLike } from "./chatTransportUrlHelpers.ts";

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
      : isRequestLike(options.input)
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
  const request = isRequestLike(options.input) ? options.input : undefined;
  const init = options.init;
  const cache = init?.cache ?? request?.cache;
  const credentials = init?.credentials ?? request?.credentials;
  const integrity = init?.integrity ?? request?.integrity;
  const keepalive = init?.keepalive ?? request?.keepalive;
  const mode = init?.mode ?? request?.mode;
  const referrer = init?.referrer ?? request?.referrer;
  const referrerPolicy = init?.referrerPolicy ?? request?.referrerPolicy;
  return {
    ...(cache !== undefined ? { cache } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
    ...(integrity !== undefined ? { integrity } : {}),
    ...(keepalive !== undefined ? { keepalive } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(referrer !== undefined ? { referrer } : {}),
    ...(referrerPolicy !== undefined ? { referrerPolicy } : {}),
  };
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
  if (isRequestLike(options.input) && !options.input.bodyUsed) {
    try {
      return { kind: "cloned-request", cloned: options.input.clone() };
    } catch {
      return { kind: "invalid" };
    }
  }
  return { kind: "invalid" };
}

/** Captures immutable admission fields synchronously before any await. */
export function captureAdmissionHeader(
  options: Readonly<CaptureAdmissionHeaderOptions>,
): CapturedAdmissionHeader {
  const capturedHeaders = _captureHeaders({
    input: options.input,
    init: options.init,
  });
  return {
    url: options.rawUrl,
    parsedUrl: options.parsedUrl,
    method: extractMethod({ input: options.input, init: options.init }),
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
