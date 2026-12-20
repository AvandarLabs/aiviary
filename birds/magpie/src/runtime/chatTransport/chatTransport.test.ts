import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  Dispatcher1Wrapper,
  EnvHttpProxyAgent,
  getGlobalDispatcher,
} from "undici";
import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
} from "../__tests__/observations.ts";
import {
  createAccounting,
  estimateInput,
} from "../inputIntegrity/inputIntegrity.ts";
import type { InputAccounting } from "../inputIntegrity/inputIntegrity.ts";
import { createDirectDispatcher } from "../ollama/ollama.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../session/session.ts";
import type {
  ChildSession,
  SessionCheckRequest,
  SessionClock,
  SessionTimerHandle,
} from "../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  MAGPIE_TURN_CORRELATION_HEADER,
  createTurnCorrelator,
  hashChatPayload,
  installChatTransport,
  installDetachedAdmissionGate,
} from "./chatTransport.ts";
import type {
  ChatModelCheckResult,
  ChatTransportCleanup,
} from "./chatTransport.ts";

const NATIVE_FETCH = globalThis.fetch;

type RecordedProviderCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
  redirect: RequestInit["redirect"];
  dispatcher: unknown;
  signal: AbortSignal | undefined;
  requestBodyUsedBeforeFetch: boolean | undefined;
};

type RecordedHttpHit = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
};

type ProviderResponder = (
  hit: Readonly<RecordedHttpHit>,
  response: ServerResponse,
) => Promise<void> | void;

type StartedServer = {
  server: Server;
  port: number;
  url: string;
};

type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

type HarnessSession = {
  session: ChildSession;
  getChecksBeforeAttempts: () => number;
  getCompleteCalls: () => number;
  setCheckHandler: (
    handler: (
      request: Readonly<SessionCheckRequest>,
    ) => Promise<ReadinessResult> | ReadinessResult,
  ) => void;
};

type CapturingFetchOptions = {
  providerPort: number;
  defaultDispatcher?: Dispatcher;
  overrideProviderCall?: (
    call: Readonly<RecordedProviderCall>,
  ) => Promise<Response> | Response | undefined;
};

type TestHarness = {
  providerServer: StartedServer;
  sinkServer: StartedServer;
  proxyServer: StartedServer;
  unrelatedServer: StartedServer;
  providerHits: RecordedHttpHit[];
  sinkRequests: RecordedHttpHit[];
  proxyRequests: RecordedHttpHit[];
  unrelatedRequests: RecordedHttpHit[];
  setProviderResponder: (responder: ProviderResponder) => void;
  setUnrelatedResponder: (responder: ProviderResponder) => void;
  resetCounters: () => void;
};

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

type StartHttpServerOptions = {
  onRequest: (request: IncomingMessage, response: ServerResponse) => void;
  onConnect?: (
    request: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ) => void;
};

type WriteSseOptions = {
  response: ServerResponse;
  content?: string;
  promptTokens?: number;
};

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  globalThis.fetch = NATIVE_FETCH;
  const tasks = cleanupTasks.splice(0).reverse();
  await tasks.reduce<Promise<void>>(async (chain, task) => {
    await chain;
    await task();
  }, Promise.resolve());
});

/** Creates an externally controllable deferred promise for async tests. */
function _createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Creates a deterministic session clock with no real timers running. */
function _createPassiveClock(): SessionClock {
  let nextHandleId = 0;
  return {
    setTimeout: () => {
      nextHandleId += 1;
      const handle: SessionTimerHandle & { id: number } = {
        id: nextHandleId,
        unref: () => {},
      };
      return handle;
    },
    clearTimeout: () => {},
  };
}

/** Creates an interactive fake timer clock for asserting idle timer traces. */
function _createManualTimerClock(): {
  clock: SessionClock;
  timerCount: () => number;
  fireNextTimer: () => boolean;
} {
  let nextHandleId = 0;
  const activeTimers = new Map<SessionTimerHandle, () => void>();
  const clock: SessionClock = {
    setTimeout: (callback) => {
      nextHandleId += 1;
      const handle: SessionTimerHandle & { id: number } = {
        id: nextHandleId,
        unref: () => {},
      };
      activeTimers.set(handle, callback);
      return handle;
    },
    clearTimeout: (handle) => {
      activeTimers.delete(handle);
    },
  };
  return {
    clock,
    timerCount: () => {
      return activeTimers.size;
    },
    fireNextTimer: () => {
      const firstEntry = activeTimers.entries().next().value;
      if (firstEntry === undefined) {
        return false;
      }
      activeTimers.delete(firstEntry[0]);
      firstEntry[1]();
      return true;
    },
  };
}

/** Creates a manually controllable SSE stream for overlapping stream tests. */
function _createControlledSseStream(): {
  stream: ReadableStream<Uint8Array>;
  sendDone: () => void;
} {
  const encoder = new TextEncoder();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      streamController = controller;
      controller.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
      );
    },
  });
  return {
    stream,
    sendDone: () => {
      streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
      streamController.close();
    },
  };
}

/** Creates a `Request` whose streaming body stalls until aborted. */
function _createStalledStreamRequest(signal?: AbortSignal): Request {
  const stalledBody = new ReadableStream<Uint8Array>({
    start: () => {},
  });
  return new Request(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stalledBody,
    signal,
    duplex: "half",
  } as RequestInit);
}

/** Races a promise against a short timeout to detect hung disposal waits. */
function _settleOrStall(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => {
        return "RESOLVED";
      },
      (error: unknown) => {
        return error instanceof Error ? error.message : String(error);
      },
    ),
    new Promise<string>((resolve) => {
      setTimeout(() => {
        resolve("STALLED");
      }, 150);
    }),
  ]);
}

/** Builds a healthy verified resident snapshot for child session tests. */
function _createHealthySnapshot(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): VerifiedResidentSnapshot {
  const checkedAtMs = overrides.checkedAtMs ?? FIXED_NOW_MS;
  const expiresAtMs = overrides.expiresAtMs ?? checkedAtMs + 600_000;
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    installedBytes: OBSERVED_INSTALLED_SIZE,
    size: SYNTHETIC_LOADED_SIZE,
    sizeVram: SYNTHETIC_LOADED_SIZE,
    contextLength: OBSERVED_CONTEXT_LENGTH,
    expiresAtMs,
    isIndefiniteLease: false,
    remainingMs: expiresAtMs - checkedAtMs,
    checkedAtMs,
    foreignCount: 0,
    foreignIdentities: [],
    acquired: false,
    hasLongerLease: false,
    needsRenewal: false,
    warnings: [],
    runner: "mlx",
    ...overrides,
  };
}

/** Builds a healthy `ReadinessResult` for isolated transport tests. */
function _healthyReadiness(): ReadinessResult {
  return { ok: true, value: _createHealthySnapshot() };
}

/** Builds a drift failure `ReadinessResult` for retry-drift tests. */
function _driftFailureReadiness(): ReadinessResult {
  return {
    ok: false,
    code: "absent-during-session",
    failure: {
      available: false,
      message: `Magpie resident ${MAGPIE_MODEL.id} disappeared before retry.`,
      fix: "Check `ollama ps`, then relaunch Magpie.",
    },
  };
}

/** Creates and starts an HTTP server on an ephemeral loopback port. */
async function _startHttpServer(
  options: Readonly<StartHttpServerOptions>,
): Promise<StartedServer> {
  const server = createServer(options.onRequest);
  if (options.onConnect !== undefined) {
    server.on("connect", options.onConnect);
  }
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  cleanupTasks.push(() => {
    return new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  return {
    server,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
  };
}

/** Reads an incoming HTTP request body into a UTF-8 string. */
async function _readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    request.on("end", () => {
      resolve();
    });
    request.on("error", (error) => {
      reject(error);
    });
  });
  return Buffer.concat(chunks).toString("utf8");
}

/** Builds a realistic OpenAI-compatible SSE response string. */
function _buildSseBody(
  options: Readonly<{ content: string; promptTokens: number }>,
): string {
  const deltaChunk = JSON.stringify({
    id: "chatcmpl-test-1",
    object: "chat.completion.chunk",
    model: MAGPIE_MODEL.id,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: options.content },
        finish_reason: "stop",
      },
    ],
  });
  const usageChunk = JSON.stringify({
    id: "chatcmpl-test-1",
    object: "chat.completion.chunk",
    model: MAGPIE_MODEL.id,
    choices: [],
    usage: {
      prompt_tokens: options.promptTokens,
      completion_tokens: 4,
      total_tokens: options.promptTokens + 4,
    },
  });
  return `data: ${deltaChunk}\n\ndata: ${usageChunk}\n\ndata: [DONE]\n\n`;
}

/** Writes an SSE 200 OK response to `options.response`. */
function _writeSseResponse(options: Readonly<WriteSseOptions>): void {
  const body = _buildSseBody({
    content: options.content ?? "OK",
    promptTokens: options.promptTokens ?? 42,
  });
  options.response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  options.response.end(body);
}

/** Builds a valid serialized chat completions JSON payload for tests. */
function _buildChatPayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    model: MAGPIE_MODEL.id,
    messages: [{ role: "user", content: "Hello Magpie." }],
    stream: true,
    stream_options: { include_usage: true },
    ...overrides,
  };
}

/** Starts a recording HTTP server forwarding each hit to `getResponder`. */
function _startRecordingServer(
  options: Readonly<{
    hits: RecordedHttpHit[];
    getResponder: () => ProviderResponder;
  }>,
): Promise<StartedServer> {
  return _startHttpServer({
    onRequest: (request, response) => {
      void _readIncomingBody(request)
        .then(async (bodyText) => {
          const hit: RecordedHttpHit = {
            method: request.method ?? "GET",
            url: request.url ?? "/",
            headers: request.headers,
            bodyText,
          };
          options.hits.push(hit);
          await options.getResponder()(hit, response);
        })
        .catch(() => {});
    },
  });
}

/** Starts a decoy HTTP/CONNECT proxy server recording every request. */
function _startProxyServer(
  proxyRequests: RecordedHttpHit[],
): Promise<StartedServer> {
  return _startHttpServer({
    onRequest: (request, response) => {
      void _readIncomingBody(request)
        .then((bodyText) => {
          proxyRequests.push({
            method: request.method ?? "GET",
            url: request.url ?? "/",
            headers: request.headers,
            bodyText,
          });
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("PROXY_HTTP_HIT");
        })
        .catch(() => {});
    },
    onConnect: (request, clientSocket) => {
      proxyRequests.push({
        method: request.method ?? "CONNECT",
        url: request.url ?? "",
        headers: request.headers,
        bodyText: "",
      });
      clientSocket.write("HTTP/1.1 502 Proxy Intercepted\r\n\r\n");
      clientSocket.end();
    },
  });
}

/** Builds the default SSE and JSON responders for `_createTestHarness`. */
function _createDefaultResponders(): {
  getProvider: () => ProviderResponder;
  setProvider: (responder: ProviderResponder) => void;
  getUnrelated: () => ProviderResponder;
  setUnrelated: (responder: ProviderResponder) => void;
} {
  let providerResponder: ProviderResponder = (_hit, response) => {
    _writeSseResponse({ response });
  };
  let unrelatedResponder: ProviderResponder = (hit, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, path: hit.url }));
  };
  return {
    getProvider: () => {
      return providerResponder;
    },
    setProvider: (responder) => {
      providerResponder = responder;
    },
    getUnrelated: () => {
      return unrelatedResponder;
    },
    setUnrelated: (responder) => {
      unrelatedResponder = responder;
    },
  };
}

/** Starts the independent redirect sink HTTP server. */
function _startSinkServer(
  sinkRequests: RecordedHttpHit[],
): Promise<StartedServer> {
  return _startRecordingServer({
    hits: sinkRequests,
    getResponder: () => {
      return (_hit, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("SINK_REACHED");
      };
    },
  });
}

/** Starts independent provider, redirect sink, decoy proxy, and ext servers. */
async function _createTestHarness(): Promise<TestHarness> {
  const providerHits: RecordedHttpHit[] = [];
  const sinkRequests: RecordedHttpHit[] = [];
  const proxyRequests: RecordedHttpHit[] = [];
  const unrelatedRequests: RecordedHttpHit[] = [];
  const responders = _createDefaultResponders();
  const [providerServer, sinkServer, proxyServer, unrelatedServer] =
    await Promise.all([
      _startRecordingServer({
        hits: providerHits,
        getResponder: responders.getProvider,
      }),
      _startSinkServer(sinkRequests),
      _startProxyServer(proxyRequests),
      _startRecordingServer({
        hits: unrelatedRequests,
        getResponder: responders.getUnrelated,
      }),
    ]);
  return {
    providerServer,
    sinkServer,
    proxyServer,
    unrelatedServer,
    providerHits,
    sinkRequests,
    proxyRequests,
    unrelatedRequests,
    setProviderResponder: responders.setProvider,
    setUnrelatedResponder: responders.setUnrelated,
    resetCounters: () => {
      providerHits.length = 0;
      sinkRequests.length = 0;
      proxyRequests.length = 0;
      unrelatedRequests.length = 0;
    },
  };
}

/** Creates a started child session with controllable check behavior. */
async function _createReadySession(): Promise<HarnessSession> {
  const owner = createSessionOwner();
  let checksBeforeAttempts = 0;
  let completeCalls = 0;
  let checkHandler: (
    request: Readonly<SessionCheckRequest>,
  ) => Promise<ReadinessResult> | ReadinessResult = () => {
    return _healthyReadiness();
  };

  const session = createSession({
    owner,
    clock: _createPassiveClock(),
    publish: () => {},
    check: async (request) => {
      if (request.phase === "request") {
        checksBeforeAttempts += 1;
      }
      if (request.phase === "complete") {
        completeCalls += 1;
      }
      return await checkHandler(request);
    },
  });
  cleanupTasks.push(() => {
    return session.dispose();
  });

  const started = await session.start();
  expect(started.ok).toBe(true);

  return {
    session,
    getChecksBeforeAttempts: () => {
      return checksBeforeAttempts;
    },
    getCompleteCalls: () => {
      return completeCalls;
    },
    setCheckHandler: (handler) => {
      checkHandler = handler;
    },
  };
}

/** Wraps `createAccounting()` to count `begin` and `resetAttempt` calls. */
function _createTrackedAccounting(): {
  accounting: InputAccounting;
  getBeginCalls: () => number;
  getResetCalls: () => number;
} {
  const base = createAccounting();
  let beginCalls = 0;
  let resetCalls = 0;
  const accounting: InputAccounting = {
    begin: (payload) => {
      beginCalls += 1;
      return base.begin(payload);
    },
    resetAttempt: () => {
      resetCalls += 1;
      base.resetAttempt();
    },
    observe: (data) => {
      base.observe(data);
    },
    finish: (usage) => {
      return base.finish(usage);
    },
    clear: () => {
      base.clear();
    },
  };
  return {
    accounting,
    getBeginCalls: () => {
      return beginCalls;
    },
    getResetCalls: () => {
      return resetCalls;
    },
  };
}

/** Normalizes RequestInit headers into a lowercase record for assertions. */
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

/** Extracts text and optional Request bytes for the capturing test fetch. */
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

/** Builds a recorded call snapshot from an intercepted test fetch. */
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

/** Records and forwards one provider call in `_createCapturingFetch`. */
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
function _createCapturingFetch(options: Readonly<CapturingFetchOptions>): {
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

/** Creates a direct dispatcher automatically closed in `afterEach`. */
function _createManagedDispatcher(): Dispatcher {
  const dispatcher = createDirectDispatcher();
  cleanupTasks.push(() => {
    return dispatcher.close();
  });
  return dispatcher;
}

/** Temporarily overrides proxy env vars and restores them after the test. */
function _setProxyEnv(proxyUrl: string): void {
  const keys = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ] as const;
  const previous = new Map<string, string | undefined>(
    keys.map((key) => {
      return [key, process.env[key]];
    }),
  );
  process.env["HTTP_PROXY"] = proxyUrl;
  process.env["http_proxy"] = proxyUrl;
  process.env["HTTPS_PROXY"] = proxyUrl;
  process.env["https_proxy"] = proxyUrl;
  process.env["ALL_PROXY"] = proxyUrl;
  process.env["all_proxy"] = proxyUrl;
  delete process.env["NO_PROXY"];
  delete process.env["no_proxy"];
  cleanupTasks.push(() => {
    keys.forEach((key) => {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
  });
}

/** Asserts that a guarded fetch returned a non-retryable 403 block response. */
async function _expectTerminalBlockResponse(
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

/** Sends a standard JSON POST chat payload through `fetchFn`. */
function _postDefaultChat(
  fetchFn: typeof fetch = globalThis.fetch,
  body: string = JSON.stringify(_buildChatPayload()),
): Promise<Response> {
  return fetchFn(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("installChatTransport", () => {
  it("preserves string, URL, Request, Uint8Array, and Blob payloads, headers, SSE streaming, and global dispatcher", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const globalDispatcherBefore = getGlobalDispatcher();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const payloadBody = JSON.stringify(_buildChatPayload());
    const customHeaders = {
      "content-type": "application/json",
      authorization: "Bearer ollama",
      "x-magpie-wire-check": "exact-value",
    };

    let callerRequest: Request | undefined;
    const inputs: Array<{ label: string; call: () => Promise<Response> }> = [
      {
        label: "string",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
        },
      },
      {
        label: "URL",
        call: () => {
          return globalThis.fetch(new URL(CHAT_COMPLETIONS_URL), {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
        },
      },
      {
        label: "Request",
        call: () => {
          callerRequest = new Request(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
          return globalThis.fetch(callerRequest);
        },
      },
      {
        label: "Uint8Array",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: new TextEncoder().encode(payloadBody),
          });
        },
      },
      {
        label: "Blob",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: new Blob([payloadBody], { type: "application/json" }),
          });
        },
      },
    ];

    await inputs.reduce<Promise<void>>(async (chain, entry) => {
      await chain;
      expect(session.reserveAttempt()).toBe(true);
      const response = await entry.call();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      const text = await response.text();
      expect(text).toContain('"content":"OK"');
      expect(text).toContain("data: [DONE]");
      session.cancelAttempt();
    }, Promise.resolve());

    expect(providerCalls).toHaveLength(5);
    providerCalls.forEach((call) => {
      expect(call.url).toBe(CHAT_COMPLETIONS_URL);
      expect(call.method).toBe("POST");
      expect(call.bodyText).toBe(payloadBody);
      expect(call.headers["authorization"]).toBe("Bearer ollama");
      expect(call.headers["x-magpie-wire-check"]).toBe("exact-value");
      expect(call.redirect).toBe("manual");
      expect(call.dispatcher).toBe(dispatcher);
    });
    expect(callerRequest?.bodyUsed).toBe(false);
    expect(harness.providerHits).toHaveLength(5);
    harness.providerHits.forEach((hit) => {
      expect(hit.bodyText).toBe(payloadBody);
      expect(hit.headers["x-magpie-wire-check"]).toBe("exact-value");
    });
    expect(getGlobalDispatcher()).toBe(globalDispatcherBefore);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  async function _proveRedirectSinkControl(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      redirectStatus: 301 | 302 | 303 | 307 | 308;
      sinkTargetUrl: string;
    }>,
  ): Promise<void> {
    options.harness.setProviderResponder((_hit, response) => {
      response.writeHead(options.redirectStatus, {
        location: options.sinkTargetUrl,
      });
      response.end("redirecting");
    });
    const positiveResponse = await NATIVE_FETCH(
      `${options.harness.providerServer.url}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload()),
      },
    );
    expect(await positiveResponse.text()).toBe("SINK_REACHED");
    expect(options.harness.sinkRequests).toHaveLength(1);
    options.harness.resetCounters();
  }

  it.each([301, 302, 303, 307, 308] as const)(
    "denies HTTP %i redirects after proving the sink is reachable, latches failure, and blocks retries",
    async (redirectStatus) => {
      const harness = await _createTestHarness();
      const sinkTargetUrl = `${harness.sinkServer.url}/redirect-target-${redirectStatus}`;
      await _proveRedirectSinkControl({
        harness,
        redirectStatus,
        sinkTargetUrl,
      });

      const { session, getChecksBeforeAttempts } = await _createReadySession();
      const { capturingFetch, providerCalls } = _createCapturingFetch({
        providerPort: harness.providerServer.port,
      });
      globalThis.fetch = capturingFetch;
      const dispose = installChatTransport({
        session,
        accounting: _createTrackedAccounting().accounting,
        dispatcher: _createManagedDispatcher(),
        checkModel: () => {
          return true;
        },
      });
      cleanupTasks.push(dispose);

      expect(session.reserveAttempt()).toBe(true);
      await _expectTerminalBlockResponse(_postDefaultChat(), /redirect/i);
      expect(harness.sinkRequests).toHaveLength(0);
      expect(
        providerCalls.map(({ url }) => {
          return url;
        }),
      ).toEqual([CHAT_COMPLETIONS_URL]);
      const latched = session.getFailure();
      expect(latched?.code).toBe("chat-redirect-denied");
      expect(latched?.message).not.toContain(sinkTargetUrl);

      await _expectTerminalBlockResponse(_postDefaultChat());
      expect(harness.sinkRequests).toHaveLength(0);
      expect(providerCalls).toHaveLength(1);
      expect(getChecksBeforeAttempts()).toBe(1);
      dispose();
      expect(globalThis.fetch).toBe(capturingFetch);
    },
  );

  it("bypasses HTTP_PROXY and decoy proxy listeners using the private direct dispatcher", async () => {
    const harness = await _createTestHarness();
    _setProxyEnv(harness.proxyServer.url);
    const proxyAgent = new Dispatcher1Wrapper(
      new EnvHttpProxyAgent({ proxyTunnel: true }),
    );
    cleanupTasks.push(() => {
      return proxyAgent.close();
    });

    // Positive control: prove proxy env + EnvHttpProxyAgent hits proxy.
    const { capturingFetch: unguardedProxyFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      defaultDispatcher: proxyAgent,
    });
    await expect(
      unguardedProxyFetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload()),
      }),
    ).rejects.toThrow();
    expect(harness.proxyRequests.length).toBeGreaterThanOrEqual(1);
    harness.resetCounters();

    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      defaultDispatcher: proxyAgent,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    expect(session.reserveAttempt()).toBe(true);
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("data: [DONE]");
    expect(harness.proxyRequests).toHaveLength(0);
    expect(harness.sinkRequests).toHaveLength(0);
    expect(
      providerCalls.map(({ url }) => {
        return url;
      }),
    ).toEqual([CHAT_COMPLETIONS_URL]);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  async function _setup503DriftTransport(harness: Readonly<TestHarness>) {
    let httpAttempts = 0;
    harness.setProviderResponder((_hit, response) => {
      httpAttempts += 1;
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "temporarily unavailable" }));
    });
    const ready = await _createReadySession();
    const tracked = _createTrackedAccounting();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session: ready.session,
      accounting: tracked.accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);
    return {
      ...ready,
      ...tracked,
      capturingFetch,
      providerCalls,
      dispose,
      getHttpAttempts: () => {
        return httpAttempts;
      },
    };
  }

  it("rechecks residency and resets accounting on retry, stopping before send on drift after 503", async () => {
    const harness = await _createTestHarness();
    const setup = await _setup503DriftTransport(harness);
    const clientCapturedFetch = globalThis.fetch;
    expect(setup.session.reserveAttempt()).toBe(true);
    const body = JSON.stringify(_buildChatPayload());
    const firstResponse = await _postDefaultChat(clientCapturedFetch, body);
    expect(firstResponse.status).toBe(503);
    await firstResponse.text();
    expect(setup.getHttpAttempts()).toBe(1);

    setup.setCheckHandler(_driftFailureReadiness);
    await _expectTerminalBlockResponse(
      _postDefaultChat(clientCapturedFetch, body),
      /disappeared/i,
    );
    await _expectTerminalBlockResponse(
      _postDefaultChat(clientCapturedFetch, body),
    );
    expect(harness.sinkRequests).toHaveLength(0);
    expect(harness.proxyRequests).toHaveLength(0);
    expect(
      setup.providerCalls.map((call) => {
        return call.url;
      }),
    ).toEqual([CHAT_COMPLETIONS_URL]);
    expect(setup.getChecksBeforeAttempts()).toBe(2);
    expect(setup.getResetCalls()).toBe(0);
    setup.dispose();
    expect(globalThis.fetch).toBe(setup.capturingFetch);
  });

  it("preserves retry semantics on ordinary network errors and distinguishes caller cancellation", async () => {
    const harness = await _createTestHarness();
    const { session, getChecksBeforeAttempts } = await _createReadySession();
    const { accounting, getResetCalls } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    let providerCallIndex = 0;
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        providerCallIndex += 1;
        if (providerCallIndex === 1) {
          throw new TypeError("fetch failed: ECONNRESET");
        }
        return undefined;
      },
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    expect(session.reserveAttempt()).toBe(true);
    const body = JSON.stringify(_buildChatPayload());

    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(session.getFailure()).toBeUndefined();

    const retryResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(retryResponse.status).toBe(200);
    await retryResponse.text();
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(2);
    expect(getChecksBeforeAttempts()).toBe(2);
    expect(getResetCalls()).toBe(0);

    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));
    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/user cancelled/);
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(2);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  async function _setupControllableGateTransport(
    harness: Readonly<TestHarness>,
  ) {
    const { session, setCheckHandler } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    let isModelValid: ChatModelCheckResult = true;
    let isOwnerCurrent = true;
    const dispose = installChatTransport({
      session: {
        ...session,
        isCurrent: () => {
          return isOwnerCurrent && session.isCurrent();
        },
      },
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return isModelValid;
      },
    });
    cleanupTasks.push(dispose);
    return {
      session,
      setCheckHandler,
      providerCalls,
      dispose,
      setOwnerCurrent: (value: boolean) => {
        isOwnerCurrent = value;
      },
      setModelValid: (value: ChatModelCheckResult) => {
        isModelValid = value;
      },
    };
  }

  it("rechecks ownership, lock, latch, and cancellation after beforeAttempt before invoking fetch", async () => {
    const harness = await _createTestHarness();
    const setup = await _setupControllableGateTransport(harness);

    const ownershipGate = _createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return ownershipGate.promise;
    });
    expect(setup.session.reserveAttempt()).toBe(true);
    const staleSend = _postDefaultChat();
    setup.setOwnerCurrent(false);
    ownershipGate.resolve(_healthyReadiness());
    await expect(staleSend).rejects.toThrow(/active/i);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeUndefined();

    setup.setOwnerCurrent(true);
    const lockGate = _createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return lockGate.promise;
    });
    const driftedSend = _postDefaultChat();
    setup.setModelValid({ ok: false, reason: "Model baseUrl drifted." });
    lockGate.resolve(_healthyReadiness());
    await _expectTerminalBlockResponse(driftedSend, /drift|lock/i);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeDefined();
    setup.dispose();
  });

  type ForbiddenRequestCase = {
    name: string;
    url: string;
    method?: string;
    body?: RequestInit["body"];
    checkModel?: () => ChatModelCheckResult;
    forbiddenLeak?: string;
  };

  function _buildForbiddenUrlCases(sinkUrl: string): ForbiddenRequestCase[] {
    return [
      {
        name: "URL credentials",
        url: "http://secretuser:secretpass@127.0.0.1:11434/v1/chat/completions",
        forbiddenLeak: "secretpass",
      },
      { name: "query string", url: `${CHAT_COMPLETIONS_URL}?extra=1` },
      { name: "empty trailing query mark", url: `${CHAT_COMPLETIONS_URL}?` },
      { name: "URL hash fragment", url: `${CHAT_COMPLETIONS_URL}#frag` },
      {
        name: "localhost alternate host",
        url: "http://localhost:11434/v1/chat/completions",
      },
      {
        name: "IPv6 loopback alternate host",
        url: "http://[::1]:11434/v1/chat/completions",
      },
      {
        name: "HTTPS protocol drift",
        url: "https://127.0.0.1:11434/v1/chat/completions",
      },
      {
        name: "alternate port endpoint drift",
        url: `${sinkUrl}/v1/chat/completions`,
      },
      {
        name: "non-chat /v1/models path on Ollama loopback",
        url: "http://127.0.0.1:11434/v1/models",
      },
    ];
  }

  function _buildForbiddenBodyCases(sinkUrl: string): ForbiddenRequestCase[] {
    return [
      {
        name: "changed ctx baseUrl on custom path",
        url: `${sinkUrl}/custom-provider/run`,
        checkModel: () => {
          return { ok: false, baseUrl: `${sinkUrl}/custom-provider` };
        },
      },
      {
        name: "GET method instead of POST",
        url: CHAT_COMPLETIONS_URL,
        method: "GET",
      },
      {
        name: "wrong payload model",
        url: CHAT_COMPLETIONS_URL,
        body: JSON.stringify(_buildChatPayload({ model: "other-model" })),
      },
      {
        name: "tagged :latest payload model instead of exact fixed id",
        url: CHAT_COMPLETIONS_URL,
        body: JSON.stringify(
          _buildChatPayload({ model: `${MAGPIE_MODEL.id}:latest` }),
        ),
      },
      {
        name: "malformed JSON body",
        url: CHAT_COMPLETIONS_URL,
        body: "{not-json",
      },
      {
        name: "invalid UTF-8 binary body",
        url: CHAT_COMPLETIONS_URL,
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      },
      {
        name: "invalid model lock on fixed URL",
        url: CHAT_COMPLETIONS_URL,
        checkModel: () => {
          return false;
        },
      },
    ];
  }

  function _buildForbiddenInit(
    testCase: Readonly<ForbiddenRequestCase>,
  ): RequestInit {
    const method = testCase.method ?? "POST";
    return method === "GET"
      ? { method }
      : {
          method,
          headers: { "content-type": "application/json" },
          body: testCase.body ?? JSON.stringify(_buildChatPayload()),
        };
  }

  async function _assertForbiddenRequestCase(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      testCase: Readonly<ForbiddenRequestCase>;
    }>,
  ): Promise<void> {
    const { harness, testCase } = options;
    harness.resetCounters();
    const { session } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel:
        testCase.checkModel ??
        (() => {
          return true;
        }),
    });
    const blockedMessage = await _expectTerminalBlockResponse(
      globalThis.fetch(testCase.url, _buildForbiddenInit(testCase)),
    );
    if (testCase.forbiddenLeak !== undefined) {
      expect(blockedMessage).not.toContain(testCase.forbiddenLeak);
      expect(session.getFailure()?.message).not.toContain(
        testCase.forbiddenLeak,
      );
    }
    expect(providerCalls, `zero sends for ${testCase.name}`).toHaveLength(0);
    expect(harness.sinkRequests).toHaveLength(0);
    expect(session.getFailure(), `latched for ${testCase.name}`).toBeDefined();
    dispose();
    await session.dispose();
  }

  it("rejects forbidden URLs, credentials, queries, hosts, methods, wrong models, bad UTF-8, and drifted ctx baseUrl before any send", async () => {
    const harness = await _createTestHarness();
    const cases = [
      ..._buildForbiddenUrlCases(harness.sinkServer.url),
      ..._buildForbiddenBodyCases(harness.sinkServer.url),
    ];
    await cases.reduce<Promise<void>>(async (chain, testCase) => {
      await chain;
      await _assertForbiddenRequestCase({ harness, testCase });
    }, Promise.resolve());
  });

  it("aligns hook estimates with final transformed messages and tools without rewriting wire bytes", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    // Magpie's `before_provider_request` runs first with small initial payload.
    const initialPayload = _buildChatPayload({
      messages: [{ role: "user", content: "short" }],
    });
    const initialEstimate = accounting.begin(initialPayload);
    expect(session.reserveAttempt()).toBe(true);

    // A later explicit extension expands messages and adds tools.
    const expandedContent = "x".repeat(40_000);
    const transformedPayload = _buildChatPayload({
      messages: [
        { role: "system", content: "System context." },
        { role: "user", content: expandedContent },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    const expectedFinalEstimate = estimateInput(transformedPayload);
    expect(expectedFinalEstimate).toBeGreaterThan(initialEstimate + 5000);

    const exactWireBody = JSON.stringify(transformedPayload);
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: exactWireBody,
    });
    expect(response.status).toBe(200);
    await response.text();

    // Wire bytes must remain completely untouched.
    expect(harness.providerHits[0]?.bodyText).toBe(exactWireBody);

    // Reconcile against the aligned final estimate, not the small initial one.
    accounting.observe({
      usage: { prompt_tokens: expectedFinalEstimate - 500 },
    });
    const verdict = accounting.finish({
      input: expectedFinalEstimate - 500,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(verdict.kind).toBe("verified");
    expect(verdict.estimate).toBe(expectedFinalEstimate);

    dispose();
  });

  async function _assertAuxiliaryEofAndCancel(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      session: Readonly<ChildSession>;
      getCompleteCalls: () => number;
      getBeginCalls: () => number;
      getResetCalls: () => number;
      compactionBody: string;
    }>,
  ): Promise<void> {
    const { harness, session, compactionBody } = options;
    const completesBefore = options.getCompleteCalls();
    const beginsBefore = options.getBeginCalls();
    const resetsBefore = options.getResetCalls();
    const auxResponse = await _postDefaultChat(
      globalThis.fetch,
      compactionBody,
    );
    expect(auxResponse.status).toBe(200);
    expect(session.getSnapshot().isGenerating).toBe(true);
    const auxText = await auxResponse.text();
    expect(auxText).toContain('"content":"OK"');
    expect(auxText).toContain("data: [DONE]");
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(options.getCompleteCalls()).toBe(completesBefore + 1);
    expect(options.getBeginCalls()).toBe(beginsBefore);
    expect(options.getResetCalls()).toBe(resetsBefore);
    expect(session.getSnapshot().lastVerifiedInput).toBe(1234);

    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    });
    const cancelledResponse = await _postDefaultChat(
      globalThis.fetch,
      compactionBody,
    );
    expect(session.getSnapshot().isGenerating).toBe(true);
    await cancelledResponse.body?.cancel("stop-compaction");
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();
  }

  async function _assertAuxiliaryAbortAndError(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      session: Readonly<ChildSession>;
      getCompleteCalls: () => number;
      compactionBody: string;
    }>,
  ): Promise<void> {
    const { harness, session, compactionBody } = options;
    const completesBeforeAbort = options.getCompleteCalls();
    const abortController = new AbortController();
    const abortedResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody,
      signal: abortController.signal,
    });
    expect(session.getSnapshot().isGenerating).toBe(true);
    const abortedRead = abortedResponse.text();
    abortController.abort(new Error("caller aborted compaction"));
    await expect(abortedRead).rejects.toThrow(/caller aborted compaction/);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(options.getCompleteCalls()).toBe(completesBeforeAbort);
    expect(session.getFailure()).toBeUndefined();

    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"choices":[{"delta":{"content":"cut"}}]}\n\n');
      setTimeout(() => {
        response.destroy(new Error("socket dropped"));
      }, 10);
    });
    const erroredResponse = await _postDefaultChat(
      globalThis.fetch,
      compactionBody,
    );
    await expect(erroredResponse.text()).rejects.toThrow();
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();
  }

  async function _assertAuxiliary503Recovery(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      session: Readonly<ChildSession>;
      compactionBody: string;
    }>,
  ): Promise<void> {
    const { harness, session, compactionBody } = options;
    let auxAttempt = 0;
    harness.setProviderResponder((_hit, response) => {
      auxAttempt += 1;
      if (auxAttempt === 1) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end('{"error":"retry"}');
        return;
      }
      _writeSseResponse({ response, content: "Recovered", promptTokens: 20 });
    });
    const aux503 = await _postDefaultChat(globalThis.fetch, compactionBody);
    expect(aux503.status).toBe(503);
    expect(session.getSnapshot().isGenerating).toBe(false);
    await aux503.text();
    const auxRecovered = await _postDefaultChat(
      globalThis.fetch,
      compactionBody,
    );
    expect(await auxRecovered.text()).toContain('"content":"Recovered"');
    expect(session.getSnapshot().isGenerating).toBe(false);
  }

  async function _assertFreshNormalTurnAfterCompaction(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      session: Readonly<ChildSession>;
      accounting: Readonly<InputAccounting>;
    }>,
  ): Promise<void> {
    const { harness, session, accounting } = options;
    harness.setProviderResponder((_hit, response) => {
      _writeSseResponse({ response, content: "Fresh", promptTokens: 20 });
    });
    const nextPayload = _buildChatPayload({
      messages: [{ role: "user", content: "Fresh turn after compaction." }],
    });
    const nextEstimate = accounting.begin(nextPayload);
    expect(session.reserveAttempt()).toBe(true);
    const nextResp = await _postDefaultChat(
      globalThis.fetch,
      JSON.stringify(nextPayload),
    );
    expect(await nextResp.text()).toContain('"content":"Fresh"');
    accounting.observe({ usage: { prompt_tokens: nextEstimate } });
    const nextVerdict = accounting.finish({
      input: nextEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(nextVerdict.kind).toBe("verified");
    expect(nextVerdict.estimate).toBe(nextEstimate);
    await session.complete({ verifiedInput: nextEstimate });
  }

  async function _assertAuxiliaryPostCheckLatch(
    options: Readonly<{
      session: Readonly<ChildSession>;
      setCheckHandler: HarnessSession["setCheckHandler"];
      providerCalls: readonly RecordedProviderCall[];
      compactionBody: string;
    }>,
  ): Promise<void> {
    options.setCheckHandler((request) => {
      return request.phase === "complete"
        ? _driftFailureReadiness()
        : _healthyReadiness();
    });
    const failingPostCheck = await _postDefaultChat(
      globalThis.fetch,
      options.compactionBody,
    );
    await expect(failingPostCheck.text()).rejects.toThrow(/disappeared/i);
    expect(options.session.getFailure()).toBeDefined();
    const callsAfterLatch = options.providerCalls.length;
    await _expectTerminalBlockResponse(
      _postDefaultChat(globalThis.fetch, options.compactionBody),
      /disappeared/i,
    );
    expect(options.providerCalls).toHaveLength(callsAfterLatch);
  }

  it("guards auxiliary compaction streams across EOF, cancel, abort, error, 503 retry, and latch without reusing normal counts", async () => {
    const harness = await _createTestHarness();
    const ready = await _createReadySession();
    const tracked = _createTrackedAccounting();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session: ready.session,
      accounting: tracked.accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    expect(ready.session.reserveAttempt()).toBe(true);
    expect((await ready.session.complete({ verifiedInput: 1234 })).ok).toBe(
      true,
    );
    const compactionBody = JSON.stringify(
      _buildChatPayload({
        messages: [{ role: "user", content: "Summarize conversation." }],
      }),
    );
    const ctx = { harness, ...ready, ...tracked, compactionBody };
    await _assertAuxiliaryEofAndCancel(ctx);
    await _assertAuxiliaryAbortAndError(ctx);
    await _assertAuxiliary503Recovery(ctx);
    await _assertFreshNormalTurnAfterCompaction(ctx);
    await _assertAuxiliaryPostCheckLatch({ ...ctx, providerCalls });
    dispose();
  });

  it("completes auxiliary SSE streams on data: [DONE] before early reader.cancel() and surfaces drift failures", async () => {
    const harness = await _createTestHarness();
    const { session, getCompleteCalls, setCheckHandler } =
      await _createReadySession();
    const { accounting, getBeginCalls, getResetCalls } =
      _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const compactionBody = JSON.stringify(
      _buildChatPayload({
        messages: [{ role: "user", content: "Summarize with SSE [DONE]." }],
      }),
    );

    // Split [DONE] across TCP writes and keep response open like keep-alive.
    // Mirror openai@7.59.0: break on data: [DONE] and cancel() before EOF.
    let releaseContentWithLiteralDone!: () => void;
    const literalDoneDelivered = new Promise<void>((resolve) => {
      releaseContentWithLiteralDone = resolve;
    });
    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
      });
      response.write(
        'data: {"choices":[{"delta":{"content":"literal data: [DONE]"}}]}\n\n',
      );
      void literalDoneDelivered
        .then(() => {
          response.write("data: [DO");
          setTimeout(() => {
            response.write("NE]\n\n");
          }, 5);
        })
        .catch(() => {});
    });

    const completesBefore = getCompleteCalls();
    const sseResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody,
    });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk contains "data: [DONE]" inside JSON content, not a sentinel.
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(decoder.decode(firstChunk.value, { stream: true })).toContain(
      "literal data: [DONE]",
    );
    expect(getCompleteCalls()).toBe(completesBefore);
    expect(session.getSnapshot().isGenerating).toBe(true);

    // Now deliver split real sentinel `data: [DONE]\n\n`, then cancel pre-EOF.
    releaseContentWithLiteralDone();
    let seenText = "";
    const readUntilDone = async (): Promise<void> => {
      const nextChunk = await reader.read();
      if (nextChunk.done) {
        return;
      }
      seenText += decoder.decode(nextChunk.value, { stream: true });
      if (seenText.includes("data: [DONE]\n\n")) {
        await reader.cancel("openai-done-sentinel");
        return;
      }
      await readUntilDone();
    };
    await readUntilDone();

    expect(seenText).toContain("data: [DONE]\n\n");
    expect(getCompleteCalls()).toBe(completesBefore + 1);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(getBeginCalls()).toBe(0);
    expect(getResetCalls()).toBe(0);

    // Post-check failure at [DONE] must reject BEFORE delivering [DONE].
    harness.setProviderResponder((_hit, response) => {
      _writeSseResponse({ response, content: "Drifted summary" });
    });
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? _driftFailureReadiness()
        : _healthyReadiness();
    });
    const driftingResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody,
    });
    const driftingReader = driftingResponse.body!.getReader();
    let sawDoneBeforeError = false;
    let driftError: unknown;
    try {
      const drain = async (): Promise<void> => {
        const step = await driftingReader.read();
        if (step.done) {
          return;
        }
        const chunkText = new TextDecoder().decode(step.value);
        if (chunkText.includes("data: [DONE]")) {
          sawDoneBeforeError = true;
          await driftingReader.cancel("sdk-received-done");
          return;
        }
        await drain();
      };
      await drain();
    } catch (error: unknown) {
      driftError = error;
    }
    expect(sawDoneBeforeError).toBe(false);
    expect(driftError).toBeInstanceOf(Error);
    expect((driftError as Error).message).toMatch(/disappeared/i);
    expect(session.getFailure()).toBeDefined();

    dispose();
  });

  it("cleans up null-body auxiliary reservation on complete() rejection without poisoning subsequent normal turns", async () => {
    const harness = await _createTestHarness();
    const { session, setCheckHandler } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    let providerCallCount = 0;
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        providerCallCount += 1;
        return providerCallCount === 1
          ? new Response(null, { status: 204 })
          : undefined;
      },
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const completeGate = _createDeferred<ReadinessResult>();
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? completeGate.promise
        : _healthyReadiness();
    });

    const callerAbort = new AbortController();
    const nullBodySend = globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
      signal: callerAbort.signal,
    });

    // Wait for `session.complete()` to start, then abort caller mid-check.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    callerAbort.abort(new Error("aborted null-body complete"));
    await expect(nullBodySend).rejects.toThrow(/aborted null-body complete/);
    completeGate.resolve(_healthyReadiness());

    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();

    // Subsequent normal turn on the SAME transport must classify and align.
    setCheckHandler(() => {
      return _healthyReadiness();
    });
    const smallInitial = _buildChatPayload({
      messages: [{ role: "user", content: "tiny" }],
    });
    accounting.begin(smallInitial);
    expect(session.reserveAttempt()).toBe(true);
    const expanded = _buildChatPayload({
      messages: [{ role: "user", content: "z".repeat(20_000) }],
    });
    const expectedEstimate = estimateInput(expanded);
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(expanded),
    });
    await normalResp.text();
    accounting.observe({ usage: { prompt_tokens: expectedEstimate } });
    const verdict = accounting.finish({
      input: expectedEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(verdict.kind).toBe("verified");
    expect(verdict.estimate).toBe(expectedEstimate);

    dispose();
  });

  function _createSseResponseWithInitialChunk(): Response {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  function _buildJsonPostInit(
    payload: Readonly<Record<string, unknown>>,
    extraHeaders?: Readonly<Record<string, string>>,
  ): RequestInit {
    return {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify(payload),
    };
  }

  it("classifies overlapping auxiliary calls during beforeAttempt without mutating normal accounting", async () => {
    const harness = await _createTestHarness();
    const { session, setCheckHandler } = await _createReadySession();
    const { accounting, getBeginCalls, getResetCalls } =
      _createTrackedAccounting();
    globalThis.fetch = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    }).capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: createTurnCorrelator().correlate,
    });
    cleanupTasks.push(dispose);

    const firstGate = _createDeferred<ReadinessResult>();
    let requestChecks = 0;
    setCheckHandler((request) => {
      if (request.phase === "request" && (requestChecks += 1) === 1) {
        return firstGate.promise;
      }
      return _healthyReadiness();
    });
    const init = _buildJsonPostInit(
      _buildChatPayload({
        messages: [{ role: "user", content: "Overlapping compaction call." }],
      }),
    );
    const [firstCall, secondCall] = [
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
    ];
    firstGate.resolve(_healthyReadiness());
    const [firstResp, secondResp] = await Promise.all([firstCall, secondCall]);
    await Promise.all([firstResp.text(), secondResp.text()]);
    expect(getBeginCalls()).toBe(0);
    expect(getResetCalls()).toBe(0);
    expect(session.getSnapshot().isGenerating).toBe(false);
    dispose();
  });

  it("rejects immediately without stalling when combinedSignal is pre-aborted before stream creation", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    let readerCancelled = false;
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            controller.enqueue(new TextEncoder().encode("chunk"));
          },
          cancel: () => {
            readerCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });
    globalThis.fetch = capturingFetch;

    const callerAbort = new AbortController();
    let checkModelCalls = 0;
    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        checkModelCalls += 1;
        // Abort callerSignal synchronously on post-response lock check.
        if (checkModelCalls === 3) {
          callerAbort.abort(new Error("pre-aborted before passthrough"));
        }
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
      signal: callerAbort.signal,
    });
    const outcome = await Promise.race([
      response.text().then(
        () => {
          return "resolved";
        },
        (error: unknown) => {
          return error instanceof Error ? error.message : String(error);
        },
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve("STALLED");
        }, 150);
      }),
    ]);
    expect(outcome).toMatch(/pre-aborted before passthrough/);
    expect(readerCancelled).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();

    dispose();
  });

  function _installCorrelatedMockTransport(
    options: Readonly<{
      providerPort: number;
      session: ChildSession;
      correlator: ReturnType<typeof createTurnCorrelator>;
      overrideProviderCall?: () => Response;
    }>,
  ): ChatTransportCleanup {
    globalThis.fetch = _createCapturingFetch({
      providerPort: options.providerPort,
      overrideProviderCall: options.overrideProviderCall,
    }).capturingFetch;
    const dispose = installChatTransport({
      session: options.session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: options.correlator.correlate,
    });
    cleanupTasks.push(dispose);
    return dispose;
  }

  it("preserves normal-turn and overlapping auxiliary reservations when an auxiliary stream cancels", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const correlator = createTurnCorrelator();
    const dispose = _installCorrelatedMockTransport({
      providerPort: harness.providerServer.port,
      session,
      correlator,
      overrideProviderCall: _createSseResponseWithInitialChunk,
    });

    const payloadObj = _buildChatPayload();
    const init = _buildJsonPostInit(payloadObj);
    const streamA = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    const streamB = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    await streamB.body?.cancel("cancel-b");
    expect(session.getSnapshot().isGenerating).toBe(true);
    await streamA.body?.cancel("cancel-a");
    expect(session.getSnapshot().isGenerating).toBe(false);

    const priorAux = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    correlator.recordHeaderToken("turn-1");
    correlator.beginPreparedTurn({
      messages: payloadObj["messages"] as readonly unknown[],
    });
    expect(session.reserveAttempt()).toBe(true);
    const normalInit = _buildJsonPostInit(payloadObj, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "turn-1",
    });
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, normalInit);
    await priorAux.body?.cancel("late-aux-cancel");
    expect(session.getSnapshot().isGenerating).toBe(true);
    await normalResp.body?.cancel("finish-normal-test");
    session.cancelAttempt();
    expect(session.getSnapshot().isGenerating).toBe(false);
    dispose();
  });

  it("releases unread non-2xx auxiliary responses immediately without poisoning future normal turns", async () => {
    const harness = await _createTestHarness();
    let requestIndex = 0;
    harness.setProviderResponder((_hit, response) => {
      requestIndex += 1;
      if (requestIndex === 1) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end('{"error":"busy"}');
        return;
      }
      _writeSseResponse({ response, content: "Normal OK" });
    });

    const { session } = await _createReadySession();
    const { accounting, getBeginCalls } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    // Auxiliary 503 is intentionally left unread (no .text() or .cancel()).
    const unread503 = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
    });
    expect(unread503.status).toBe(503);
    expect(session.getSnapshot().isGenerating).toBe(false);

    // Next normal turn on the same transport classifies as normal and aligns.
    const smallPayload = _buildChatPayload({
      messages: [{ role: "user", content: "tiny" }],
    });
    accounting.begin(smallPayload);
    expect(session.reserveAttempt()).toBe(true);
    const largePayload = _buildChatPayload({
      messages: [{ role: "user", content: "q".repeat(16_000) }],
    });
    const expectedEstimate = estimateInput(largePayload);
    const beginsBeforeNormal = getBeginCalls();
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(largePayload),
    });
    await normalResp.text();
    expect(getBeginCalls()).toBe(beginsBeforeNormal + 1);
    accounting.observe({ usage: { prompt_tokens: expectedEstimate } });
    expect(
      accounting.finish({
        input: expectedEstimate,
        cacheRead: 0,
        cacheWrite: 0,
      }).estimate,
    ).toBe(expectedEstimate);

    await unread503.body?.cancel();
    dispose();
  });

  it("handles post-[DONE] aborts without stalling and guards mid-complete() cancellations", async () => {
    const harness = await _createTestHarness();
    const { session, getCompleteCalls, setCheckHandler } =
      await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    let callCount = 0;
    const cancelReasons: unknown[] = [];
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        callCount += 1;
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            if (!sent) {
              sent = true;
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              return;
            }
            // Suspend pull indefinitely like an open keep-alive connection.
            return new Promise<void>(() => {});
          },
          cancel: (reason) => {
            cancelReasons.push(reason);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    // Case A: Post-[DONE] suspended keep-alive read must reject on abort.
    const abortA = new AbortController();
    const respA = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
      signal: abortA.signal,
    });
    const readerA = respA.body!.getReader();
    const firstRead = await readerA.read();
    expect(firstRead.done).toBe(false);
    expect(getCompleteCalls()).toBe(1);
    const postDoneRead = readerA.read();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    abortA.abort(new Error("abort after done"));
    const postDoneOutcome = await Promise.race([
      postDoneRead.then(
        () => {
          return "resolved";
        },
        (error: unknown) => {
          return error instanceof Error ? error.message : String(error);
        },
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve("STALLED");
        }, 150);
      }),
    ]);
    expect(postDoneOutcome).toMatch(/abort after done/);

    // Case B: Cancel mid-complete() must not throw TypeError into catch.
    cancelReasons.length = 0;
    const completeGate = _createDeferred<ReadinessResult>();
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? completeGate.promise
        : _healthyReadiness();
    });
    const respB = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
    });
    const readerB = respB.body!.getReader();
    const pendingRead = readerB.read();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    await readerB.cancel("cancel-during-complete");
    completeGate.resolve(_healthyReadiness());
    const readResult = await pendingRead;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(readResult.done).toBe(true);
    expect(cancelReasons).toEqual(["cancel-during-complete"]);
    expect(callCount).toBe(2);
    expect(session.getSnapshot().isGenerating).toBe(false);

    dispose();
  });

  it("handles empty chunks across CRLF and bare SSE data lines without false [DONE] completion", async () => {
    const harness = await _createTestHarness();
    const { session, getCompleteCalls } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode("data: [DONE]\r"),
      new Uint8Array(0),
      encoder.encode("\ndata: extra\r\n\r\n"),
      encoder.encode("data: [DONE]\ndata\n\n"),
      encoder.encode("data: [DONE]\n\n"),
    ];
    let chunkIndex = 0;
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            const nextBytes = chunks[chunkIndex];
            chunkIndex += 1;
            if (nextBytes === undefined) {
              controller.close();
              return;
            }
            controller.enqueue(nextBytes);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
    });
    const reader = response.body!.getReader();
    // First 4 chunks are non-[DONE] events (split CRLF+empty and bare `data`).
    await reader.read();
    await reader.read();
    await reader.read();
    await reader.read();
    expect(getCompleteCalls()).toBe(0);
    // Chunk 5 is the real `data: [DONE]\n\n` sentinel.
    await reader.read();
    expect(getCompleteCalls()).toBe(1);
    await reader.cancel();
    expect(session.getSnapshot().isGenerating).toBe(false);

    dispose();
  });

  async function _assertInvalidUtf8BodyLatches(
    options: Readonly<{
      accounting: Readonly<InputAccounting>;
      dispatcher: Dispatcher;
      send: () => Promise<Response>;
    }>,
  ): Promise<void> {
    const { session } = await _createReadySession();
    const dispose = installChatTransport({
      session,
      accounting: options.accounting,
      dispatcher: options.dispatcher,
      checkModel: () => {
        return true;
      },
    });
    await _expectTerminalBlockResponse(options.send(), /body|payload/i);
    expect(session.getFailure()?.code).toBe("chat-invalid-payload");
    dispose();
  }

  async function _assertDisposedStreamSkipsComplete(
    options: Readonly<{
      harness: Readonly<TestHarness>;
      getCompleteCalls: () => number;
      dispose: ChatTransportCleanup;
    }>,
  ): Promise<void> {
    const doneGate = _createDeferred<void>();
    options.harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"choices":[{"delta":{"content":"open"}}]}\n\n');
      void doneGate.promise
        .then(() => {
          response.end("data: [DONE]\n\n");
        })
        .catch(() => {});
    });
    const openAux = await _postDefaultChat();
    const openReader = openAux.body!.getReader();
    await openReader.read();
    options.dispose();
    const completesBeforeDrain = options.getCompleteCalls();
    doneGate.resolve();
    await expect(openReader.read()).rejects.toThrow(/active/i);
    expect(options.getCompleteCalls()).toBe(completesBeforeDrain);
  }

  async function _assertInvalidUtf8BlobAndRequest(
    options: Readonly<{
      accounting: Readonly<InputAccounting>;
      dispatcher: Dispatcher;
    }>,
  ): Promise<void> {
    const invalidJsonBytes = new Uint8Array([
      ...new TextEncoder().encode(
        `{"model":"${MAGPIE_MODEL.id}","messages":[{"role":"user","content":"`,
      ),
      0xff,
      0xfe,
      ...new TextEncoder().encode('"}]}'),
    ]);
    await _assertInvalidUtf8BodyLatches({
      ...options,
      send: () => {
        return globalThis.fetch(CHAT_COMPLETIONS_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: new Blob([invalidJsonBytes], { type: "application/json" }),
        });
      },
    });
    await _assertInvalidUtf8BodyLatches({
      ...options,
      send: () => {
        return globalThis.fetch(
          new Request(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: invalidJsonBytes,
          }),
        );
      },
    });
  }

  it("preserves Request.signal with undefined init.signal, enforces fatal UTF-8 on Blob/Request, and skips stale complete()", async () => {
    const harness = await _createTestHarness();
    const { session, getCompleteCalls } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const requestAbort = new AbortController();
    requestAbort.abort(new Error("request signal preserved"));
    const abortedRequest = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
      signal: requestAbort.signal,
    });
    await expect(
      globalThis.fetch(abortedRequest, { signal: undefined }),
    ).rejects.toThrow(/request signal preserved/);
    expect(providerCalls).toHaveLength(0);
    expect(session.getFailure()).toBeUndefined();

    await _assertDisposedStreamSkipsComplete({
      harness,
      getCompleteCalls,
      dispose,
    });
    await _assertInvalidUtf8BlobAndRequest({ accounting, dispatcher });
  });

  it("does not call session.cancelAttempt() before latching on a thrown redirect error", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    globalThis.fetch = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        throw new TypeError("unexpected redirect encountered");
      },
    }).capturingFetch;

    const events: string[] = [];
    const dispose = installChatTransport({
      session: {
        ...session,
        cancelAttempt: () => {
          events.push("cancelAttempt");
          session.cancelAttempt();
        },
        fail: (failure: Parameters<ChildSession["fail"]>[0]) => {
          events.push("fail");
          return session.fail(failure);
        },
      },
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    await _expectTerminalBlockResponse(_postDefaultChat(), /redirect/i);
    expect(events).toEqual(["fail"]);
    dispose();
  });

  it("handles successive, overlapping, and external fetch overrides without stacking or clobbering newer owners", async () => {
    const harness = await _createTestHarness();
    const { session: session1 } = await _createReadySession();
    const { session: session2 } = await _createReadySession();
    const { accounting: accounting1 } = _createTrackedAccounting();
    const { accounting: accounting2 } = _createTrackedAccounting();
    const dispatcher1 = _createManagedDispatcher();
    const dispatcher2 = _createManagedDispatcher();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    const originalFetch = capturingFetch;
    globalThis.fetch = originalFetch;

    // Serial install -> dispose -> verify idempotence and stale denial.
    const disposeFirstSerial = installChatTransport({
      session: session1,
      accounting: accounting1,
      dispatcher: dispatcher1,
      checkModel: () => {
        return true;
      },
    });
    const capturedFirstWrapper = globalThis.fetch;
    expect(capturedFirstWrapper).not.toBe(originalFetch);

    disposeFirstSerial();
    disposeFirstSerial();
    expect(globalThis.fetch).toBe(originalFetch);

    await expect(
      capturedFirstWrapper(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload()),
      }),
    ).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);

    // Overlapping install: session 2 replaces session 1 before dispose1 runs.
    const disposeOverlap1 = installChatTransport({
      session: session1,
      accounting: accounting1,
      dispatcher: dispatcher1,
      checkModel: () => {
        return true;
      },
    });
    const overlapWrapper1 = globalThis.fetch;

    const disposeOverlap2 = installChatTransport({
      session: session2,
      accounting: accounting2,
      dispatcher: dispatcher2,
      checkModel: () => {
        return true;
      },
    });
    const overlapWrapper2 = globalThis.fetch;
    expect(overlapWrapper2).not.toBe(overlapWrapper1);

    disposeOverlap1();
    expect(globalThis.fetch).toBe(overlapWrapper2);

    await expect(
      overlapWrapper1(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload()),
      }),
    ).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);

    expect(session2.reserveAttempt()).toBe(true);
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload()),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]?.dispatcher).toBe(dispatcher2);

    disposeOverlap2();
    expect(globalThis.fetch).toBe(originalFetch);

    // External fetch replacement is never overwritten by an older dispose().
    const disposeExternal = installChatTransport({
      session: session2,
      accounting: accounting2,
      dispatcher: dispatcher2,
      checkModel: () => {
        return true;
      },
    });
    const externalFetch: typeof fetch = (input, init) => {
      return originalFetch(input, init);
    };
    globalThis.fetch = externalFetch;
    disposeExternal();
    expect(globalThis.fetch).toBe(externalFetch);
  });

  it("delegates unrelated trusted extension fetches and Ollama control endpoints unchanged", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const dispatcher = _createManagedDispatcher();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    // Unrelated server redirects to prove unrelated fetches keep follow mode.
    harness.setUnrelatedResponder((hit, response) => {
      if (hit.url === "/ext-redirect") {
        response.writeHead(302, {
          location: `${harness.unrelatedServer.url}/ext-final`,
        });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ ok: true, path: hit.url, body: hit.bodyText }),
      );
    });

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const redirectedExt = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ext-redirect`,
    );
    expect(redirectedExt.status).toBe(200);
    expect(await redirectedExt.json()).toEqual({
      ok: true,
      path: "/ext-final",
      body: "",
    });

    // Unrelated extension POST stays intact even when session is latched.
    session.fail({
      available: false,
      code: "test-latch",
      message: "Session blocked.",
      fix: "Relaunch Magpie.",
    });
    const postExt = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ext-webhook`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "status" }),
      },
    );
    expect(postExt.status).toBe(200);
    expect(await postExt.json()).toEqual({
      ok: true,
      path: "/ext-webhook",
      body: '{"event":"status"}',
    });

    // Ollama control `/api/tags` passes through untouched (never deadlocks).
    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [] }));
    });
    const tagsResponse = await globalThis.fetch(
      `${MAGPIE_MODEL.origin}/api/tags`,
    );
    expect(tagsResponse.status).toBe(200);
    expect(await tagsResponse.json()).toEqual({ models: [] });
    expect(
      providerCalls.filter(({ url }) => {
        return url === CHAT_COMPLETIONS_URL;
      }),
    ).toHaveLength(0);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  it.each([
    ["first-then-second", "first"],
    ["second-then-first", "second"],
  ] as const)(
    "preserves reservation, timer, and fresh post-chat proof between overlapping auxiliary streams (%s)",
    async (_label, order) => {
      const harness = await _createTestHarness();
      const fakeClock = _createManualTimerClock();
      const checks: Array<{ phase: string; allowRenew?: boolean }> = [];
      const session = createSession({
        owner: createSessionOwner(),
        clock: fakeClock.clock,
        publish: () => {},
        check: (request) => {
          checks.push({ phase: request.phase, allowRenew: request.allowRenew });
          return Promise.resolve(_healthyReadiness());
        },
      });
      await session.start();
      const streams = [
        _createControlledSseStream(),
        _createControlledSseStream(),
      ];
      let streamIndex = 0;
      globalThis.fetch = _createCapturingFetch({
        providerPort: harness.providerServer.port,
        overrideProviderCall: () => {
          const chosen = streams[streamIndex]!.stream;
          streamIndex += 1;
          return new Response(chosen, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      }).capturingFetch;
      const dispose = installChatTransport({
        session,
        accounting: _createTrackedAccounting().accounting,
        dispatcher: _createManagedDispatcher(),
        checkModel: () => {
          return true;
        },
        correlateAttempt: createTurnCorrelator().correlate,
      });
      cleanupTasks.push(dispose);

      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload()),
      };
      const [respA, respB] = [
        await globalThis.fetch(CHAT_COMPLETIONS_URL, init),
        await globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      ];
      const ordered =
        order === "first"
          ? [
              { resp: respA, done: streams[0]!.sendDone },
              { resp: respB, done: streams[1]!.sendDone },
            ]
          : [
              { resp: respB, done: streams[1]!.sendDone },
              { resp: respA, done: streams[0]!.sendDone },
            ];
      ordered[0]!.done();
      await ordered[0]!.resp.text();
      expect(session.getSnapshot().isGenerating).toBe(true);
      expect(fakeClock.timerCount()).toBe(0);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: false });

      ordered[1]!.done();
      await ordered[1]!.resp.text();
      expect(session.getSnapshot().isGenerating).toBe(false);
      expect(fakeClock.timerCount()).toBe(1);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: true });
      expect(fakeClock.fireNextTimer()).toBe(true);
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      expect(checks.at(-1)).toEqual({ phase: "idle", allowRenew: true });
      await session.dispose();
    },
  );

  it.each([
    ["missing Content-Type", undefined],
    ["wrong text/plain Content-Type", "text/plain"],
    ["wrong application/json Content-Type", "application/json"],
  ] as const)(
    "runs auxiliary [DONE] post-chat proof regardless of %s when stream remains open",
    async (_label, contentType) => {
      const harness = await _createTestHarness();
      const { session, getCompleteCalls, setCheckHandler } =
        await _createReadySession();
      globalThis.fetch = _createCapturingFetch({
        providerPort: harness.providerServer.port,
        overrideProviderCall: () => {
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull: (controller) => {
              if (!sent) {
                sent = true;
                controller.enqueue(
                  new TextEncoder().encode("data: [DONE]\n\n"),
                );
                return;
              }
              return new Promise<void>(() => {});
            },
          });
          return new Response(body, {
            status: 200,
            headers:
              contentType === undefined
                ? undefined
                : { "content-type": contentType },
          });
        },
      }).capturingFetch;
      const dispose = installChatTransport({
        session,
        accounting: _createTrackedAccounting().accounting,
        dispatcher: _createManagedDispatcher(),
        checkModel: () => {
          return true;
        },
      });
      cleanupTasks.push(dispose);

      const reqInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(_buildChatPayload({ stream: true })),
      };
      const reader = (
        await globalThis.fetch(CHAT_COMPLETIONS_URL, reqInit)
      ).body!.getReader();
      expect((await reader.read()).done).toBe(false);
      expect(getCompleteCalls()).toBe(1);
      await reader.cancel("done");
      expect(session.getSnapshot().isGenerating).toBe(false);

      setCheckHandler((request) => {
        return request.phase === "complete"
          ? _driftFailureReadiness()
          : _healthyReadiness();
      });
      const drifted = (
        await globalThis.fetch(CHAT_COMPLETIONS_URL, reqInit)
      ).body!.getReader();
      await expect(drifted.read()).rejects.toThrow(/disappeared/i);
      expect(session.getFailure()?.code).toBe("absent-during-session");
      dispose();
    },
  );

  it("defers non-streamed auxiliary completion to EOF even if response claims text/event-stream", async () => {
    const harness = await _createTestHarness();
    const { session, getCompleteCalls } = await _createReadySession();
    const encoder = new TextEncoder();
    const eofGate = _createDeferred<void>();
    let step = 0;
    globalThis.fetch = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            step += 1;
            if (step === 1) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              return;
            }
            await eofGate.promise;
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    }).capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(_buildChatPayload({ stream: false })),
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(getCompleteCalls()).toBe(0);
    eofGate.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(getCompleteCalls()).toBe(1);
    dispose();
  });

  it("snapshots mutable URL, init, Headers, and Uint8Array bytes at admission across async wait", async () => {
    const harness = await _createTestHarness();
    const { session, setCheckHandler } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const gate = _createDeferred<ReadinessResult>();
    setCheckHandler(() => {
      return gate.promise;
    });
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const originalJson = JSON.stringify(_buildChatPayload());
    const mutableUrl = new URL(CHAT_COMPLETIONS_URL);
    const mutableHeaders = new Headers({
      "content-type": "application/json",
      "x-snapshot-check": "original",
    });
    const mutableBytes = new TextEncoder().encode(originalJson);
    const mutableInit: RequestInit = {
      method: "POST",
      headers: mutableHeaders,
      body: mutableBytes,
    };

    expect(session.reserveAttempt()).toBe(true);
    const pending = globalThis.fetch(mutableUrl, mutableInit);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    mutableUrl.port = String(harness.sinkServer.port);
    mutableUrl.pathname = "/hijacked";
    mutableInit.method = "GET";
    mutableHeaders.set("x-snapshot-check", "mutated");
    mutableHeaders.set("x-injected", "evil");
    mutableBytes.fill(0x20);
    mutableInit.body = JSON.stringify({ model: "other-model", messages: [] });

    gate.resolve(_healthyReadiness());
    await (await pending).text();

    expect(harness.sinkRequests).toHaveLength(0);
    expect(providerCalls[0]?.url).toBe(CHAT_COMPLETIONS_URL);
    expect(providerCalls[0]?.method).toBe("POST");
    expect(providerCalls[0]?.headers["x-snapshot-check"]).toBe("original");
    expect(providerCalls[0]?.headers["x-injected"]).toBeUndefined();
    expect(providerCalls[0]?.bodyText).toBe(originalJson);
    expect(harness.providerHits[0]?.bodyText).toBe(originalJson);
    dispose();
  });

  it("snapshots mutable Request headers at admission across async readiness wait", async () => {
    const harness = await _createTestHarness();
    const { session, setCheckHandler } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const gate = _createDeferred<ReadinessResult>();
    setCheckHandler(() => {
      return gate.promise;
    });
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const originalJson = JSON.stringify(_buildChatPayload());
    const mutableRequest = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-req-header": "before-wait",
      },
      body: originalJson,
    });
    expect(session.reserveAttempt()).toBe(true);
    const pending = globalThis.fetch(mutableRequest);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    mutableRequest.headers.set("x-req-header", "mutated-during-wait");
    gate.resolve(_healthyReadiness());
    await (await pending).text();

    expect(providerCalls[0]?.headers["x-req-header"]).toBe("before-wait");
    expect(providerCalls[0]?.bodyText).toBe(originalJson);
    expect(mutableRequest.bodyUsed).toBe(false);
    dispose();
  });

  it("inherits a valid Request POST body when init.body is null and rejects genuinely missing bodies", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const payloadJson = JSON.stringify(_buildChatPayload());
    const requestWithBody = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payloadJson,
    });
    const inherited = await globalThis.fetch(requestWithBody, { body: null });
    expect(inherited.status).toBe(200);
    await inherited.text();
    expect(providerCalls[0]?.bodyText).toBe(payloadJson);
    expect(session.getFailure()).toBeUndefined();

    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, { method: "POST", body: null }),
      /missing or unsupported body/i,
    );
    expect(session.getFailure()?.code).toBe("chat-invalid-payload");
    dispose();
  });

  it("rejects a bodyless Request with init.body === null as chat-invalid-payload", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    globalThis.fetch = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    }).capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const emptyRequest = new Request(CHAT_COMPLETIONS_URL, { method: "POST" });
    await _expectTerminalBlockResponse(
      globalThis.fetch(emptyRequest, { body: null }),
      /missing or unsupported body/i,
    );
    expect(session.getFailure()?.code).toBe("chat-invalid-payload");
    dispose();
  });

  it("settles stalled cloned Request body read on session disposal", async () => {
    const harness = await _createTestHarness();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const { session } = await _createReadySession();
    const dispose = installChatTransport({
      session,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);

    const pending = globalThis.fetch(_createStalledStreamRequest());
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    await session.dispose();
    expect(await _settleOrStall(pending)).toMatch(/disposed|active/i);
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("settles stalled cloned Request body read on transport disposal or caller abort", async () => {
    const harness = await _createTestHarness();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const { session } = await _createReadySession();
    const { accounting } = _createTrackedAccounting();
    const disposeTransport = installChatTransport({
      session,
      accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    const pendingDispose = globalThis.fetch(_createStalledStreamRequest());
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    disposeTransport();
    expect(await _settleOrStall(pendingDispose)).toMatch(/active/i);

    const disposeAbort = installChatTransport({
      session,
      accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    const callerAbort = new AbortController();
    const pendingAbort = globalThis.fetch(
      _createStalledStreamRequest(callerAbort.signal),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    callerAbort.abort(new Error("caller aborted body read"));
    expect(await _settleOrStall(pendingAbort)).toMatch(
      /caller aborted body read/,
    );
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(0);
    disposeAbort();
  });

  async function _assertReplacementTransportRestoresOnQuit(
    options: Readonly<{
      session2: Readonly<ChildSession>;
      capturingFetch: typeof fetch;
      providerCalls: readonly RecordedProviderCall[];
    }>,
  ): Promise<void> {
    const dispose2 = installChatTransport({
      session: options.session2,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    expect(options.session2.reserveAttempt()).toBe(true);
    const healthyResp = await _postDefaultChat();
    expect(healthyResp.status).toBe(200);
    await healthyResp.text();
    expect(options.providerCalls).toHaveLength(1);
    dispose2();
    expect(globalThis.fetch).toBe(options.capturingFetch);
  }

  it("retains a detached fail-closed admission gate across replacement until final quit", async () => {
    const harness = await _createTestHarness();
    const { session: session1 } = await _createReadySession();
    const { session: session2 } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const gateBlockReasons: string[] = [];
    const dispose1 = installChatTransport({
      session: session1,
      accounting: _createTrackedAccounting().accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      onGateBlocked: () => {
        gateBlockReasons.push("blocked");
        return new Error("Magpie detached admission gate blocked send.");
      },
    });
    const wrapper1 = globalThis.fetch;

    dispose1({ keepGate: true });
    expect(globalThis.fetch).not.toBe(capturingFetch);
    expect(globalThis.fetch).not.toBe(wrapper1);
    await _expectTerminalBlockResponse(
      _postDefaultChat(),
      "Magpie detached admission gate blocked send.",
    );
    expect(gateBlockReasons).toEqual(["blocked"]);
    expect(providerCalls).toHaveLength(0);

    const unrelated = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ping`,
    );
    expect(unrelated.status).toBe(200);
    await unrelated.text();
    await _assertReplacementTransportRestoresOnQuit({
      session2,
      capturingFetch,
      providerCalls,
    });
  });

  function _installGatedCorrelatedTransport(
    options: Readonly<{
      providerPort: number;
      session: ChildSession;
      accounting: InputAccounting;
      correlator: ReturnType<typeof createTurnCorrelator>;
      setCheckHandler: (
        handler: (
          request: Readonly<SessionCheckRequest>,
        ) => Promise<ReadinessResult> | ReadinessResult,
      ) => void;
    }>,
  ) {
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: options.providerPort,
    });
    globalThis.fetch = capturingFetch;
    const firstGate = _createDeferred<ReadinessResult>();
    let requestChecks = 0;
    options.setCheckHandler((request) => {
      return request.phase === "request" && (requestChecks += 1) === 1
        ? firstGate.promise
        : _healthyReadiness();
    });
    const dispose = installChatTransport({
      session: options.session,
      accounting: options.accounting,
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: options.correlator.correlate,
    });
    cleanupTasks.push(dispose);
    return { firstGate, providerCalls, dispose };
  }

  it("rejects duplicate primary correlation during in-flight primary attempt before mutating counts", async () => {
    const harness = await _createTestHarness();
    const { session, setCheckHandler } = await _createReadySession();
    const { accounting, getBeginCalls } = _createTrackedAccounting();
    const correlator = createTurnCorrelator();
    const { firstGate, providerCalls, dispose } =
      _installGatedCorrelatedTransport({
        providerPort: harness.providerServer.port,
        session,
        accounting,
        correlator,
        setCheckHandler,
      });

    correlator.recordHeaderToken("dup-token");
    correlator.beginPreparedTurn({
      messages: _buildChatPayload()["messages"] as readonly unknown[],
    });
    expect(session.reserveAttempt()).toBe(true);
    const hdr = { [MAGPIE_TURN_CORRELATION_HEADER]: "dup-token" };
    const large = _buildChatPayload({
      messages: [{ role: "user", content: "x".repeat(40_000) }],
    });
    const primaryPending = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(large, hdr),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(getBeginCalls()).toBe(1);
    const dup = _buildChatPayload({
      messages: [{ role: "user", content: "tiny overlapping call" }],
    });
    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, _buildJsonPostInit(dup, hdr)),
      /ambiguous|duplicate/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(getBeginCalls()).toBe(1);
    firstGate.resolve(_healthyReadiness());
    await _expectTerminalBlockResponse(primaryPending, /ambiguous|duplicate/i);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("does not grant primary attribution to an identical-payload headerless request when a nonce was issued", () => {
    const correlator = createTurnCorrelator();
    const messages = [{ role: "user", content: "identical payload" }];
    correlator.recordHeaderToken("primary-nonce");
    correlator.beginPreparedTurn({ messages });

    const payloadHash = hashChatPayload({ messages });
    const headerless = correlator.correlate({
      correlationToken: undefined,
      payloadHash,
    });
    expect(headerless).toEqual({ kind: "auxiliary" });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

    const tagged = correlator.correlate({
      correlationToken: "primary-nonce",
      payloadHash,
    });
    expect(tagged.kind).toBe("primary");
    if (tagged.kind === "primary") {
      tagged.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  it("recognizes a fresh Magpie nonce issued during a prepared turn as an auxiliary operation while rejecting unknown tokens", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "primary prompt" }];
    const summaryMessages = [{ role: "user", content: "compact summary" }];
    correlator.recordHeaderToken("primary-1");
    correlator.beginPreparedTurn({ messages: primaryMessages });
    correlator.recordHeaderToken("summary-2");

    const summaryHash = hashChatPayload({ messages: summaryMessages });
    expect(
      correlator.correlate({
        correlationToken: "summary-2",
        payloadHash: summaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(
      correlator.correlate({
        correlationToken: "summary-2",
        payloadHash: summaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(
      correlator.correlate({
        correlationToken: "forged-3",
        payloadHash: summaryHash,
      }),
    ).toMatchObject({ kind: "reject-ambiguous" });
    expect(
      correlator.correlate({
        correlationToken: "primary-1",
        payloadHash: hashChatPayload({ messages: primaryMessages }),
      }).kind,
    ).toBe("primary");
  });

  async function _postChatAndRead(
    payload: Readonly<Record<string, unknown>>,
    headers?: Readonly<Record<string, string>>,
  ): Promise<void> {
    const response = await globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(payload, headers),
    );
    await response.text();
  }

  it("keeps identical-payload headerless auxiliary and tagged overlapping summary isolated from primary transport counts", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { getBeginCalls } = _createTrackedAccounting();
    const correlator = createTurnCorrelator();
    const dispose = _installCorrelatedMockTransport({
      providerPort: harness.providerServer.port,
      session,
      correlator,
    });

    const primary = _buildChatPayload({
      messages: [{ role: "user", content: "shared prompt" }],
    });
    const summary = _buildChatPayload({
      messages: [{ role: "user", content: "compaction summary" }],
    });
    correlator.recordHeaderToken("primary-t1");
    correlator.beginPreparedTurn({
      messages: primary["messages"] as readonly unknown[],
    });
    correlator.recordHeaderToken("summary-t2");
    expect(session.reserveAttempt()).toBe(true);

    await _postChatAndRead(primary);
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    await _postChatAndRead(summary, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "summary-t2",
    });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    expect(getBeginCalls()).toBe(0);

    await _postChatAndRead(primary, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "primary-t1",
    });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
    session.cancelAttempt();
    dispose();
  });

  it("retains a live pending primary nonce across an unrelated headerless fetch and another header hook", () => {
    const correlator = createTurnCorrelator();
    const preparedPrimary = [{ role: "user", content: "primary prompt" }];
    const editedPrimary = [{ role: "user", content: "edited primary prompt" }];

    correlator.recordHeaderToken("primary-live");
    expect(
      correlator.correlate({
        correlationToken: undefined,
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "unrelated filtered fetch" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });

    correlator.recordHeaderToken("aux-2");
    expect(
      correlator.correlate({
        correlationToken: "aux-2",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "second tagged aux" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });

    correlator.beginPreparedTurn({ messages: preparedPrimary });
    const primaryResult = correlator.correlate({
      correlationToken: "primary-live",
      payloadHash: hashChatPayload({ messages: editedPrimary }),
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      expect(primaryResult.shouldRecomputeEstimate).toBe(true);
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  it("retires standalone nonces via lifecycle clear or idle scoping without affecting a transformed primary", () => {
    const correlator = createTurnCorrelator();
    const preparedPrimary = [{ role: "user", content: "primary prompt" }];
    const editedPrimary = [{ role: "user", content: "transformed primary" }];

    correlator.recordAuxiliaryHeaderToken("idle-summary");
    correlator.recordHeaderToken("abandoned-summary");
    correlator.clearPendingHeader();

    correlator.recordHeaderToken("primary-1");
    correlator.beginPreparedTurn({ messages: preparedPrimary });
    const primaryResult = correlator.correlate({
      correlationToken: "primary-1",
      payloadHash: hashChatPayload({ messages: editedPrimary }),
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      expect(primaryResult.shouldRecomputeEstimate).toBe(true);
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
    expect(
      correlator.correlate({
        correlationToken: "abandoned-summary",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "late summary" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });
  });

  it.each(["primary-first", "summary-first"] as const)(
    "rejects both ambiguous pending headers when primary has a downstream edit (%s)",
    (order) => {
      const correlator = createTurnCorrelator();
      const preparedPrimary = [{ role: "user", content: "prepared primary" }];
      const editedHash = hashChatPayload({
        messages: [{ role: "user", content: "downstream edited primary" }],
      });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "s".repeat(12_800) }],
      });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: preparedPrimary });

      const calls =
        order === "primary-first"
          ? [
              { correlationToken: "primary-tok", payloadHash: editedHash },
              { correlationToken: "summary-tok", payloadHash: summaryHash },
            ]
          : [
              { correlationToken: "summary-tok", payloadHash: summaryHash },
              { correlationToken: "primary-tok", payloadHash: editedHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });
    },
  );

  it.each(["summary-first", "primary-first"] as const)(
    "rejects both ambiguous pending headers for identical payloads (%s)",
    (order) => {
      const correlator = createTurnCorrelator();
      const sharedMessages = [{ role: "user", content: "shared payload" }];
      const sharedHash = hashChatPayload({ messages: sharedMessages });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: sharedMessages });

      const calls =
        order === "summary-first"
          ? [
              { correlationToken: "summary-tok", payloadHash: sharedHash },
              { correlationToken: "primary-tok", payloadHash: sharedHash },
            ]
          : [
              { correlationToken: "primary-tok", payloadHash: sharedHash },
              { correlationToken: "summary-tok", payloadHash: sharedHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });
    },
  );

  function _expectRetiredAndNextTurn(
    options: Readonly<{
      correlator: ReturnType<typeof createTurnCorrelator>;
      retiredToken: string;
      retiredHash: string;
    }>,
  ): void {
    const nextMessages = [{ role: "user", content: "next primary request" }];
    const nextHash = hashChatPayload({ messages: nextMessages });
    options.correlator.recordHeaderToken("next-primary-tok");
    options.correlator.beginPreparedTurn({ messages: nextMessages });
    expect(
      options.correlator.correlate({
        correlationToken: options.retiredToken,
        payloadHash: options.retiredHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(
      options.correlator.correlate({
        correlationToken: "unknown-tok",
        payloadHash: options.retiredHash,
      }),
    ).toMatchObject({ kind: "reject-ambiguous" });
    const nextPrimary = options.correlator.correlate({
      correlationToken: "next-primary-tok",
      payloadHash: nextHash,
    });
    expect(nextPrimary.kind).toBe("primary");
    if (nextPrimary.kind === "primary") {
      nextPrimary.onAttemptSettled(true);
    }
    expect(options.correlator.hasConfirmedPrimaryResponse()).toBe(true);
  }

  it.each(["summary-first", "primary-first"] as const)(
    "rejects both ambiguous pending headers for distinct unchanged payloads (%s) and retires on clear",
    (order) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "primary request" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "concurrent summary" }],
      });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: primaryMessages });

      const calls =
        order === "summary-first"
          ? [
              { correlationToken: "summary-tok", payloadHash: summaryHash },
              { correlationToken: "primary-tok", payloadHash: primaryHash },
            ]
          : [
              { correlationToken: "primary-tok", payloadHash: primaryHash },
              { correlationToken: "summary-tok", payloadHash: summaryHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });

      correlator.clear();
      _expectRetiredAndNextTurn({
        correlator,
        retiredToken: "summary-tok",
        retiredHash: summaryHash,
      });
    },
  );

  function _seedPendingCapacityBoundary(
    options: Readonly<{
      correlator: ReturnType<typeof createTurnCorrelator>;
      peakPendingHeaders: number;
      includeSummary: boolean;
    }>,
  ): { auxCount: number } {
    const auxCount = options.includeSummary
      ? options.peakPendingHeaders - 2
      : options.peakPendingHeaders - 1;
    options.correlator.recordHeaderToken("primary-tok");
    Array.from({ length: auxCount }, (_entry, index) => {
      return `aux-tok-${index + 1}`;
    }).forEach((token) => {
      options.correlator.recordHeaderToken(token);
    });
    if (options.includeSummary) {
      options.correlator.recordHeaderToken("summary-tok");
    }
    Array.from({ length: auxCount }, (_entry, index) => {
      return `aux-tok-${index + 1}`;
    }).forEach((token) => {
      const result = options.correlator.correlate({
        correlationToken: token,
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: `aux payload ${token}` }],
        }),
      });
      expect(result).toEqual({ kind: "auxiliary" });
    });
    return { auxCount };
  }

  it.each([128, 129] as const)(
    "refuses to confirm a summary before primary settles at peak %i pending headers",
    (peakPendingHeaders) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "primary payload" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "summary payload" }],
      });

      _seedPendingCapacityBoundary({
        correlator,
        peakPendingHeaders,
        includeSummary: true,
      });
      correlator.beginPreparedTurn({ messages: primaryMessages });

      const summaryResult = correlator.correlate({
        correlationToken: "summary-tok",
        payloadHash: summaryHash,
      });
      expect(summaryResult).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

      const primaryResult = correlator.correlate({
        correlationToken: "primary-tok",
        payloadHash: primaryHash,
      });
      expect(primaryResult).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    },
  );

  it("still binds the sole remaining primary at exact 128 pending headers without overflow", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "sole primary" }];
    const primaryHash = hashChatPayload({ messages: primaryMessages });

    _seedPendingCapacityBoundary({
      correlator,
      peakPendingHeaders: 128,
      includeSummary: false,
    });
    correlator.beginPreparedTurn({ messages: primaryMessages });

    const primaryResult = correlator.correlate({
      correlationToken: "primary-tok",
      payloadHash: primaryHash,
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  function _expectPrimaryBindsAfterReset(
    options: Readonly<{
      correlator: ReturnType<typeof createTurnCorrelator>;
      token: string;
      messages: ReadonlyArray<Readonly<{ role: string; content: string }>>;
    }>,
  ): void {
    options.correlator.recordHeaderToken(options.token);
    options.correlator.beginPreparedTurn({ messages: options.messages });
    const result = options.correlator.correlate({
      correlationToken: options.token,
      payloadHash: hashChatPayload({ messages: options.messages }),
    });
    expect(result.kind).toBe("primary");
    if (result.kind === "primary") {
      result.onAttemptSettled(true);
    }
    expect(options.correlator.hasConfirmedPrimaryResponse()).toBe(true);
  }

  it.each(["clear", "clearPendingHeader"] as const)(
    "keeps overflow ambiguity active until %s resets it",
    (resetMethod) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "post-overflow turn" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });

      _seedPendingCapacityBoundary({
        correlator,
        peakPendingHeaders: 129,
        includeSummary: true,
      });
      const settledSummary = correlator.correlate({
        correlationToken: "summary-tok",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "settled summary" }],
        }),
      });
      expect(settledSummary).toEqual({ kind: "auxiliary" });

      correlator.recordHeaderToken("candidate-after-drain");
      correlator.beginPreparedTurn({ messages: primaryMessages });
      expect(
        correlator.correlate({
          correlationToken: "candidate-after-drain",
          payloadHash: primaryHash,
        }),
      ).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

      correlator.clear();
      if (resetMethod === "clearPendingHeader") {
        _seedPendingCapacityBoundary({
          correlator,
          peakPendingHeaders: 129,
          includeSummary: true,
        });
        correlator.clearPendingHeader();
      }
      _expectPrimaryBindsAfterReset({
        correlator,
        token: "fresh-after-reset",
        messages: primaryMessages,
      });
    },
  );

  it("latches chat-correlation-ambiguous when 129-header overflow blocks a summary fetch", async () => {
    const harness = await _createTestHarness();
    const { session, getChecksBeforeAttempts } = await _createReadySession();
    const correlator = createTurnCorrelator();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: correlator.correlate,
    });
    cleanupTasks.push(dispose);

    const payload = _buildChatPayload({
      messages: [{ role: "user", content: "overflow primary" }],
    });
    _seedPendingCapacityBoundary({
      correlator,
      peakPendingHeaders: 129,
      includeSummary: true,
    });
    correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    const summaryInit = _buildJsonPostInit(payload, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "summary-tok",
    });

    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, summaryInit),
      /ambiguous/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    expect(getChecksBeforeAttempts()).toBe(0);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("latches chat-correlation-ambiguous immediately on ambiguous primary reject and blocks retries", async () => {
    const harness = await _createTestHarness();
    const { session, getChecksBeforeAttempts } = await _createReadySession();
    const correlator = createTurnCorrelator();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: correlator.correlate,
    });
    cleanupTasks.push(dispose);

    const payload = _buildChatPayload({
      messages: [{ role: "user", content: "ambiguous primary" }],
    });
    correlator.recordHeaderToken("primary-tok");
    correlator.recordHeaderToken("summary-tok");
    correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    const init = _buildJsonPostInit(payload, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "primary-tok",
    });

    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      /ambiguous/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(session.signal.aborted).toBe(true);
    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      /ambiguous/i,
    );
    expect(getChecksBeforeAttempts()).toBe(0);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  function _queueMicrotaskCallback(
    options: Readonly<{ offset: number; callback: () => void }>,
  ): void {
    const step = (remaining: number): void => {
      if (remaining <= 0) {
        options.callback();
        return;
      }
      void Promise.resolve().then(() => {
        step(remaining - 1);
      });
    };
    step(options.offset);
  }

  function _wrapSessionOwnership(
    options: Readonly<{
      session: ChildSession;
      isOwnerCurrent: (() => boolean) | undefined;
    }>,
  ): ChildSession {
    if (options.isOwnerCurrent === undefined) {
      return options.session;
    }
    const checkCurrent = options.isOwnerCurrent;
    return {
      ...options.session,
      isCurrent: () => {
        return checkCurrent() && options.session.isCurrent();
      },
    };
  }

  async function _setupSpiedHeaderlessCorrelator(
    options: Readonly<{
      messageContent: string;
      isOwnerCurrent?: () => boolean;
    }>,
  ) {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const correlator = createTurnCorrelator();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    let correlateCalls = 0;
    const dispose = installChatTransport({
      session: _wrapSessionOwnership({
        session,
        isOwnerCurrent: options.isOwnerCurrent,
      }),
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: (input) => {
        correlateCalls += 1;
        return correlator.correlate(input);
      },
    });
    cleanupTasks.push(dispose);
    const messages = [{ role: "user", content: options.messageContent }];
    correlator.beginPreparedTurn({ messages });
    return {
      session,
      payload: _buildChatPayload({ messages }),
      providerCalls,
      dispose,
      getCorrelateCalls: () => {
        return correlateCalls;
      },
    };
  }

  it.each([1, 2, 3] as const)(
    "rechecks caller cancellation after outer validation await before correlating at microtask offset %i",
    async (offset) => {
      const setup = await _setupSpiedHeaderlessCorrelator({
        messageContent: "headerless cancel race",
      });
      const callerAbort = new AbortController();
      const fetchPromise = globalThis.fetch(CHAT_COMPLETIONS_URL, {
        ..._buildJsonPostInit(setup.payload),
        signal: callerAbort.signal,
      });
      _queueMicrotaskCallback({
        offset,
        callback: () => {
          callerAbort.abort(new Error("aborted before correlation"));
        },
      });
      await expect(fetchPromise).rejects.toThrow(/aborted before correlation/);
      expect(setup.getCorrelateCalls()).toBe(0);
      expect(setup.session.getFailure()).toBeUndefined();
      expect(setup.providerCalls).toHaveLength(0);
      setup.dispose();
    },
  );

  it("rechecks transport ownership after outer validation await before correlating", async () => {
    let isOwnerCurrent = true;
    const setup = await _setupSpiedHeaderlessCorrelator({
      messageContent: "ownership lost before correlate",
      isOwnerCurrent: () => {
        return isOwnerCurrent;
      },
    });
    const fetchPromise = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(setup.payload),
    );
    _queueMicrotaskCallback({
      offset: 2,
      callback: () => {
        isOwnerCurrent = false;
      },
    });
    await expect(fetchPromise).rejects.toThrow(/active/i);
    expect(setup.getCorrelateCalls()).toBe(0);
    expect(setup.session.getFailure()).toBeUndefined();
    expect(setup.providerCalls).toHaveLength(0);
    setup.dispose();
  });

  it("rechecks existing latch after outer validation await before correlating", async () => {
    const setup = await _setupSpiedHeaderlessCorrelator({
      messageContent: "latched before correlate",
    });
    const fetchPromise = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(setup.payload),
    );
    _queueMicrotaskCallback({
      offset: 2,
      callback: () => {
        setup.session.fail({
          available: false,
          code: "prior-runtime-fault",
          message: "Prior runtime failure latched during validation.",
          fix: "Relaunch Magpie.",
        });
      },
    });
    await _expectTerminalBlockResponse(
      fetchPromise,
      "Prior runtime failure latched during validation.",
    );
    expect(setup.getCorrelateCalls()).toBe(0);
    expect(setup.session.getFailure()?.code).toBe("prior-runtime-fault");
    expect(setup.providerCalls).toHaveLength(0);
    setup.dispose();
  });

  it("still leaves a header-filtered primary unconfirmed after a retired standalone summary", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "unconfirmed primary" }];
    const primaryHash = hashChatPayload({ messages: primaryMessages });

    correlator.recordHeaderToken("summary-abandoned");
    correlator.clearPendingHeader();
    correlator.recordHeaderToken("primary-filtered");
    correlator.beginPreparedTurn({ messages: primaryMessages });

    expect(
      correlator.correlate({
        correlationToken: undefined,
        payloadHash: primaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
  });

  function _createDeferredCancelResponse(
    options: Readonly<{
      mode: "redirect" | "model-lock-drift";
      sinkUrl: string;
      onCancel: () => Promise<void>;
      onDrift: () => void;
    }>,
  ): Response {
    const body = new ReadableStream<Uint8Array>({
      cancel: () => {
        return options.onCancel();
      },
    });
    if (options.mode === "redirect") {
      return new Response(body, {
        status: 307,
        headers: { location: `${options.sinkUrl}/redir` },
      });
    }
    options.onDrift();
    return new Response(body, { status: 200 });
  }

  function _installControllableModelTransport(
    options: Readonly<{
      session: ChildSession;
      isModelValid: () => boolean;
    }>,
  ): ChatTransportCleanup {
    const dispose = installChatTransport({
      session: options.session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: options.isModelValid,
    });
    cleanupTasks.push(dispose);
    return dispose;
  }

  function _createDeferredCancelOverride(
    options: Readonly<{
      mode: "redirect" | "model-lock-drift";
      sinkUrl: string;
      session: ChildSession;
      cancelStarted: Deferred<void>;
      cancelRelease: Deferred<void>;
      onDrift: () => void;
    }>,
  ) {
    let downstreamCalls = 0;
    let latchDuringCancel: string | undefined;
    return {
      overrideProviderCall: () => {
        downstreamCalls += 1;
        if (downstreamCalls > 1) {
          return new Response("{}", { status: 200 });
        }
        return _createDeferredCancelResponse({
          mode: options.mode,
          sinkUrl: options.sinkUrl,
          onCancel: () => {
            latchDuringCancel = options.session.getFailure()?.code;
            options.cancelStarted.resolve();
            return options.cancelRelease.promise;
          },
          onDrift: options.onDrift,
        });
      },
      getDownstreamCalls: () => {
        return downstreamCalls;
      },
      getLatchDuringCancel: () => {
        return latchDuringCancel;
      },
    };
  }

  async function _setupDeferredBodyCancel(
    mode: "redirect" | "model-lock-drift",
  ) {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const cancelStarted = _createDeferred<void>();
    const cancelRelease = _createDeferred<void>();
    let isModelValid = true;
    const override = _createDeferredCancelOverride({
      mode,
      sinkUrl: harness.sinkServer.url,
      session,
      cancelStarted,
      cancelRelease,
      onDrift: () => {
        isModelValid = false;
      },
    });
    const { capturingFetch } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: override.overrideProviderCall,
    });
    globalThis.fetch = capturingFetch;
    const dispose = _installControllableModelTransport({
      session,
      isModelValid: () => {
        return isModelValid;
      },
    });
    return {
      session,
      cancelStarted,
      cancelRelease,
      dispose,
      getDownstreamCalls: override.getDownstreamCalls,
      getLatchDuringCancel: override.getLatchDuringCancel,
    };
  }

  it.each([
    { mode: "redirect" as const, expectedCode: "chat-redirect-denied" },
    {
      mode: "model-lock-drift" as const,
      expectedCode: "chat-model-lock-drift",
    },
  ])(
    "latches $mode failure before deferred response body cleanup settles and blocks concurrent sends",
    async ({ mode, expectedCode }) => {
      const setup = await _setupDeferredBodyCancel(mode);
      try {
        const firstFetch = _postDefaultChat();
        await setup.cancelStarted.promise;

        expect(setup.getLatchDuringCancel()).toBe(expectedCode);
        expect(setup.session.getFailure()?.code).toBe(expectedCode);

        const secondFetch = _postDefaultChat();
        await _expectTerminalBlockResponse(secondFetch);
        expect(setup.getDownstreamCalls()).toBe(1);

        const firstSettled = await Promise.race([
          firstFetch,
          new Promise<"STALLED">((resolve) => {
            setTimeout(() => {
              resolve("STALLED");
            }, 150);
          }),
        ]);
        expect(firstSettled).not.toBe("STALLED");
        if (firstSettled !== "STALLED") {
          await _expectTerminalBlockResponse(Promise.resolve(firstSettled));
        }
      } finally {
        setup.cancelRelease.resolve();
        setup.dispose();
      }
    },
  );

  function _installSimpleTransport(
    session: ChildSession,
  ): ChatTransportCleanup {
    const dispose = installChatTransport({
      session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);
    return dispose;
  }

  it("returns non-retryable 403 from a captured superseded guard when latched without touching the replacement owner", async () => {
    const harness = await _createTestHarness();
    const { session: oldSession } = await _createReadySession();
    const { session: newSession } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const disposeOld = _installSimpleTransport(oldSession);
    const capturedOldGuard = globalThis.fetch;

    oldSession.fail({
      available: false,
      code: "chat-correlation-ambiguous",
      message: "Latched ambiguity before reload.",
      fix: "Relaunch Magpie.",
    });
    disposeOld({ keepGate: true });
    const disposeNew = _installSimpleTransport(newSession);

    await _expectTerminalBlockResponse(
      _postDefaultChat(capturedOldGuard),
      "Latched ambiguity before reload.",
    );
    expect(providerCalls).toHaveLength(0);
    expect(newSession.getFailure()).toBeUndefined();
    expect(newSession.isCurrent()).toBe(true);
    disposeNew();
  });

  it("returns non-retryable 403 from a superseded detached gate when latched without calling onBlocked", async () => {
    const harness = await _createTestHarness();
    const { session: newSession } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    let onBlockedCalls = 0;
    const disposeGate = installDetachedAdmissionGate({
      onBlocked: () => {
        onBlockedCalls += 1;
        return new Error("should not run after supersede");
      },
      getFailure: () => {
        return {
          available: false,
          code: "chat-correlation-ambiguous",
          message: "Latched before detached gate superseded.",
          fix: "Relaunch Magpie.",
        };
      },
    });
    cleanupTasks.push(disposeGate);
    const capturedGate = globalThis.fetch;
    const disposeNew = _installSimpleTransport(newSession);

    await _expectTerminalBlockResponse(
      _postDefaultChat(capturedGate),
      "Latched before detached gate superseded.",
    );
    expect(onBlockedCalls).toBe(0);
    expect(providerCalls).toHaveLength(0);
    expect(newSession.getFailure()).toBeUndefined();
    disposeNew();
  });

  it("still rejects an unlatched captured superseded guard as inactive", async () => {
    const harness = await _createTestHarness();
    const { session } = await _createReadySession();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    cleanupTasks.push(dispose);
    const capturedGuard = globalThis.fetch;
    dispose();

    await expect(_postDefaultChat(capturedGuard)).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);
  });

  async function _expectRunAbortedResponse(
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

  async function _setupPreparedRunSignalTransport(runAbort: AbortController) {
    const harness = await _createTestHarness();
    const ready = await _createReadySession();
    const correlator = createTurnCorrelator();
    const { capturingFetch, providerCalls } = _createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session: ready.session,
      accounting: createAccounting(),
      dispatcher: _createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: correlator.correlate,
      getPreparedRunSignal: (token) => {
        return correlator.matchesPreparedTurn(token)
          ? runAbort.signal
          : undefined;
      },
    });
    cleanupTasks.push(dispose);
    return { ...ready, correlator, providerCalls, dispose };
  }

  it.each(["tagged-primary", "headerless"] as const)(
    "returns non-retryable 499 without sends or latch when omitted-signal prepared run aborts (%s)",
    async (mode) => {
      const runAbort = new AbortController();
      const setup = await _setupPreparedRunSignalTransport(runAbort);
      const payload = _buildChatPayload({
        messages: [{ role: "user", content: `omitted ${mode}` }],
      });
      const headers: Record<string, string> = {};
      if (mode === "tagged-primary") {
        setup.correlator.recordHeaderToken("primary-tok");
        headers[MAGPIE_TURN_CORRELATION_HEADER] = "primary-tok";
      }
      setup.correlator.beginPreparedTurn({
        messages: payload["messages"] as readonly unknown[],
      });
      runAbort.abort(new Error("prepared run aborted"));

      await _expectRunAbortedResponse(
        globalThis.fetch(
          CHAT_COMPLETIONS_URL,
          _buildJsonPostInit(payload, headers),
        ),
      );
      expect(setup.getChecksBeforeAttempts()).toBe(0);
      expect(setup.providerCalls).toHaveLength(0);
      expect(setup.session.getFailure()).toBeUndefined();
      setup.dispose();
    },
  );

  it("preserves independent lifetime of tagged and headerless auxiliary calls when prepared run aborts", async () => {
    const runAbort = new AbortController();
    const setup = await _setupPreparedRunSignalTransport(runAbort);
    const primaryPayload = _buildChatPayload({
      messages: [{ role: "user", content: "prepared primary" }],
    });
    const auxPayload = _buildChatPayload({
      messages: [{ role: "user", content: "independent aux" }],
    });
    setup.correlator.recordHeaderToken("primary-tok");
    setup.correlator.beginPreparedTurn({
      messages: primaryPayload["messages"] as readonly unknown[],
    });
    setup.correlator.recordHeaderToken("summary-tok");
    runAbort.abort(new Error("primary aborted"));

    const taggedAux = await globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(auxPayload, {
        [MAGPIE_TURN_CORRELATION_HEADER]: "summary-tok",
      }),
    );
    expect(taggedAux.status).toBe(200);
    await taggedAux.text();

    const headerlessAux = await globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(auxPayload),
    );
    expect(headerlessAux.status).toBe(200);
    await headerlessAux.text();

    expect(setup.providerCalls).toHaveLength(2);
    expect(setup.session.getFailure()).toBeUndefined();
    expect(setup.correlator.hasConfirmedPrimaryResponse()).toBe(false);
    setup.dispose();
  });

  it("returns non-retryable 499 when omitted-signal prepared run aborts during beforeAttempt", async () => {
    const runAbort = new AbortController();
    const setup = await _setupPreparedRunSignalTransport(runAbort);
    const readinessGate = _createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return readinessGate.promise;
    });
    const payload = _buildChatPayload({
      messages: [{ role: "user", content: "abort during beforeAttempt" }],
    });
    setup.correlator.recordHeaderToken("primary-tok");
    setup.correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    expect(setup.session.reserveAttempt()).toBe(true);

    const pending = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      _buildJsonPostInit(payload, {
        [MAGPIE_TURN_CORRELATION_HEADER]: "primary-tok",
      }),
    );
    await Promise.resolve();
    runAbort.abort(new Error("canceled while awaiting readiness"));

    await _expectRunAbortedResponse(pending);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeUndefined();
    readinessGate.resolve(_healthyReadiness());
    setup.dispose();
  });

  it("ignores asynchronous rejection from deferred response body cancel after latching", async () => {
    const setup = await _setupDeferredBodyCancel("redirect");
    try {
      const firstFetch = _postDefaultChat();
      await setup.cancelStarted.promise;
      await _expectTerminalBlockResponse(firstFetch, /redirect/i);
      setup.cancelRelease.reject(new Error("stream cancel rejected"));
      await Promise.resolve();
      expect(setup.session.getFailure()?.code).toBe("chat-redirect-denied");
      expect(setup.getDownstreamCalls()).toBe(1);
    } finally {
      setup.dispose();
    }
  });
});
