import { expect } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { createAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  createTurnCorrelator,
  installChatTransport,
} from "../chatTransport.ts";
import type { ChatTransportCleanup } from "../chatTransport.ts";
import {
  buildChatPayload,
  buildJsonPostInit,
} from "./chatTransportClockHelpers.ts";
import type {
  CapturingFetchOptions,
  RecordedProviderCall,
} from "./chatTransportFixture.types.ts";
import {
  NATIVE_FETCH,
  createManagedDispatcher,
  createTrackedAccounting,
  registerCleanup,
} from "./chatTransportServerHelpers.ts";

type ProviderForwardOptions = {
  input: Parameters<typeof fetch>[0];
  rawUrl: string;
  effectiveInit: RequestInit & { dispatcher?: unknown };
  options: Readonly<CapturingFetchOptions>;
  providerCalls: RecordedProviderCall[];
};

type BuildRecordedCallOptions = {
  input: Parameters<typeof fetch>[0];
  rawUrl: string;
  effectiveInit: RequestInit & { dispatcher?: unknown };
  bodyText: string;
};

function _headersToRecord(
  headers: RequestInit["headers"],
): Record<string, string> {
  const record: Record<string, string> = {};
  if (headers === undefined) {
    return record;
  }
  new Headers(headers).forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

async function _extractCapturedBody(
  options: Readonly<{
    input: Parameters<typeof fetch>[0];
    init: RequestInit | undefined;
  }>,
): Promise<{ bodyText: string; requestBytes: Uint8Array | undefined }> {
  const body = options.init?.body;
  if (typeof body === "string") {
    return { bodyText: body, requestBytes: undefined };
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const view = ArrayBuffer.isView(body)
      ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      : new Uint8Array(body);
    return {
      bodyText: new TextDecoder().decode(view),
      requestBytes: undefined,
    };
  }
  if (body instanceof Blob) {
    return { bodyText: await body.text(), requestBytes: undefined };
  }
  if (options.input instanceof Request && !options.input.bodyUsed) {
    const requestBytes = new Uint8Array(
      await options.input.clone().arrayBuffer(),
    );
    return {
      bodyText: new TextDecoder().decode(requestBytes),
      requestBytes,
    };
  }
  return { bodyText: "", requestBytes: undefined };
}

function _buildRecordedProviderCall(
  options: Readonly<BuildRecordedCallOptions>,
): RecordedProviderCall {
  const { input, rawUrl, effectiveInit, bodyText } = options;
  const isRequest = input instanceof Request;
  const method = (
    effectiveInit.method ?? (isRequest ? input.method : "GET")
  ).toUpperCase();
  return {
    url: rawUrl,
    method,
    headers: _headersToRecord(
      effectiveInit.headers ?? (isRequest ? input.headers : undefined),
    ),
    bodyText,
    redirect:
      effectiveInit.redirect ?? (isRequest ? input.redirect : undefined),
    dispatcher: effectiveInit.dispatcher,
    signal: effectiveInit.signal ?? (isRequest ? input.signal : undefined),
    requestBodyUsedBeforeFetch: isRequest ? input.bodyUsed : undefined,
  };
}

async function _forwardCapturedProviderCall(
  params: Readonly<ProviderForwardOptions>,
): Promise<Response> {
  const { input, rawUrl, effectiveInit, options, providerCalls } = params;
  const { bodyText, requestBytes } = await _extractCapturedBody({
    input,
    init: effectiveInit,
  });
  const recorded = _buildRecordedProviderCall({
    input,
    rawUrl,
    effectiveInit,
    bodyText,
  });
  providerCalls.push(recorded);
  const overridden = await options.overrideProviderCall?.(recorded);
  if (overridden !== undefined) {
    return overridden;
  }
  if (!rawUrl.startsWith(`${MAGPIE_MODEL.origin}/`)) {
    return await NATIVE_FETCH(input, effectiveInit);
  }
  const rewrittenUrl = rawUrl.replace(
    MAGPIE_MODEL.origin,
    `http://127.0.0.1:${options.providerPort}`,
  );
  if (input instanceof Request) {
    const forwardedInit = {
      method: input.method,
      headers: input.headers,
      ...(requestBytes !== undefined && requestBytes.byteLength > 0
        ? { body: requestBytes }
        : {}),
      signal: input.signal,
      ...effectiveInit,
    };
    return await NATIVE_FETCH(rewrittenUrl, forwardedInit as RequestInit);
  }
  return await NATIVE_FETCH(rewrittenUrl, effectiveInit);
}

/** Creates a capturing fetch forwarding `127.0.0.1:11434` to ephemeral TCP. */
export function createCapturingFetch(
  options: Readonly<CapturingFetchOptions>,
): {
  capturingFetch: typeof fetch;
  providerCalls: RecordedProviderCall[];
} {
  const providerCalls: RecordedProviderCall[] = [];
  const capturingFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const hasExplicitDispatcher =
      (init as { dispatcher?: unknown } | undefined)?.dispatcher !== undefined;
    const effectiveInit = {
      ...init,
      ...(options.defaultDispatcher !== undefined && !hasExplicitDispatcher
        ? { dispatcher: options.defaultDispatcher }
        : {}),
    } as RequestInit & { dispatcher?: unknown };
    const isProviderTarget =
      rawUrl.startsWith(`${MAGPIE_MODEL.origin}/`) ||
      rawUrl.includes("/chat/completions");
    if (isProviderTarget) {
      return await _forwardCapturedProviderCall({
        input,
        rawUrl,
        effectiveInit,
        options,
        providerCalls,
      });
    }
    return await NATIVE_FETCH(input, effectiveInit);
  };
  return { capturingFetch, providerCalls };
}

/** Asserts that a guarded fetch returned a non-retryable 403 block response. */
export async function expectTerminalBlockResponse(
  responsePromise: Promise<Response>,
  pattern?: RegExp | string,
): Promise<string> {
  const response = await responsePromise;
  expect(response.ok).toBe(false);
  expect(response.status).toBe(403);
  expect(response.headers.get("x-should-retry")).toBe("false");
  const body = (await response.json()) as {
    error?: { message?: string; type?: string };
  };
  expect(body.error?.type).toBe("magpie_runtime_blocked");
  const message = body.error?.message ?? "";
  if (pattern instanceof RegExp) {
    expect(message).toMatch(pattern);
  } else if (typeof pattern === "string") {
    expect(message).toContain(pattern);
  }
  return message;
}

/** Asserts that a guarded fetch returned a non-retryable 499 abort response. */
export async function expectRunAbortedResponse(
  responsePromise: Promise<Response>,
): Promise<void> {
  const response = await responsePromise;
  expect(response.ok).toBe(false);
  expect(response.status).toBe(499);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(response.headers.get("x-magpie-run-aborted")).toBe("true");
  const body = (await response.json()) as {
    error?: { type?: string; code?: string };
  };
  expect(body.error?.type).toBe("magpie_run_aborted");
  expect(body.error?.code).toBe("run-aborted");
}

/** Sends a standard JSON POST chat payload through `fetchFn`. */
export function postDefaultChat(
  fetchFn: typeof fetch = globalThis.fetch,
  body: string = JSON.stringify(buildChatPayload()),
): Promise<Response> {
  return fetchFn(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

/** Sends a JSON chat payload and drains its response body text. */
export async function postChatAndRead(
  payload: Readonly<Record<string, unknown>>,
  headers?: Readonly<Record<string, string>>,
): Promise<void> {
  const response = await globalThis.fetch(
    CHAT_COMPLETIONS_URL,
    buildJsonPostInit(payload, headers),
  );
  await response.text();
}

/** Installs a basic chat transport with checkModel: true and cleanup. */
export function installSimpleTransport(
  session: ChildSession,
): ChatTransportCleanup {
  const dispose = installChatTransport({
    session,
    accounting: createAccounting(),
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
  });
  registerCleanup(dispose);
  return dispose;
}

/** Installs a correlated transport with a capturing mock provider fetch. */
export function installCorrelatedMockTransport(
  options: Readonly<{
    providerPort: number;
    session: ChildSession;
    correlator: ReturnType<typeof createTurnCorrelator>;
    overrideProviderCall?: () => Response;
  }>,
): ChatTransportCleanup {
  globalThis.fetch = createCapturingFetch({
    providerPort: options.providerPort,
    overrideProviderCall: options.overrideProviderCall,
  }).capturingFetch;
  const dispose = installChatTransport({
    session: options.session,
    accounting: createTrackedAccounting().accounting,
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
    correlateAttempt: options.correlator.correlate,
  });
  registerCleanup(dispose);
  return dispose;
}
