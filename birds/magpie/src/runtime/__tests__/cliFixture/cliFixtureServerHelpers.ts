import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  OBSERVED_MODEL_ID,
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../observations.ts";
import {
  DEFAULT_WARM_LEASE_MS,
  RECORD_SCHEMA,
  RENEWED_LEASE_MS,
} from "./cliFixture.constants.ts";
import type {
  CliEndpointResponse,
  CliHttpRequest,
  CliServerHandlers,
  CreateCliFixtureOptions,
  EndpointKey,
  MutableServerState,
  OllamaRequestOptions,
} from "./cliFixture.types.ts";
import {
  parseJsonBody,
  writeDefaultChatResponse,
} from "./cliFixtureSseHelpers.ts";

type DispatchValidEndpointOptions = {
  endpoint: EndpointKey;
  captured: Readonly<CliHttpRequest>;
  response: ServerResponse;
  state: MutableServerState;
  sinkUrl: string;
};

/** Reads an incoming HTTP request body into a UTF-8 string. */
function _readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

/** Checks that an object has exact keys and no extras. */
function _hasExactKeys(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    expectedKeys: readonly string[];
  }>,
): boolean {
  const keys = Object.keys(options.record);
  return (
    keys.length === options.expectedKeys.length &&
    options.expectedKeys.every((key) => {
      return Object.hasOwn(options.record, key);
    })
  );
}

/** Waits for `delayMs`, cancelling immediately if `response` closes early. */
function _waitResponseDelay(
  options: Readonly<{ response: ServerResponse; delayMs: number }>,
): Promise<void> {
  return new Promise((resolvePromise) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      options.response.removeListener("close", onClose);
      resolvePromise();
    }, options.delayMs);
    timer.unref?.();
    options.response.once("close", onClose);
  });
}

/** Writes a scripted `CliEndpointResponse` with optional delay. */
async function _writeCustomResponse(
  options: Readonly<{
    response: ServerResponse;
    custom: Readonly<CliEndpointResponse>;
  }>,
): Promise<void> {
  const { response, custom } = options;
  if (custom.delayMs !== undefined && custom.delayMs > 0) {
    await _waitResponseDelay({ response, delayMs: custom.delayMs });
  }
  if (response.destroyed || response.writableEnded) {
    return;
  }
  if (custom.stream !== undefined) {
    await custom.stream(response);
    return;
  }
  const isObjectBody = typeof custom.body === "object" && custom.body !== null;
  const headers: Record<string, string> = isObjectBody
    ? { "content-type": "application/json", ...custom.headers }
    : { ...custom.headers };
  response.writeHead(custom.status, headers);
  if (custom.body === undefined) {
    response.end();
    return;
  }
  response.end(isObjectBody ? JSON.stringify(custom.body) : custom.body);
}

/** Validates request method and body and returns a matched endpoint key. */
function _matchValidEndpoint(
  captured: Readonly<CliHttpRequest>,
): EndpointKey | undefined {
  if (captured.method === "GET" && captured.path === "/api/tags") {
    return captured.rawBody === "" ? "tags" : undefined;
  }
  if (captured.method === "GET" && captured.path === "/api/ps") {
    return captured.rawBody === "" ? "ps" : undefined;
  }
  if (captured.method === "POST" && captured.path === "/api/show") {
    const parsed = RECORD_SCHEMA.safeParse(captured.body);
    return parsed.success &&
      _hasExactKeys({ record: parsed.data, expectedKeys: ["model"] }) &&
      parsed.data["model"] === OBSERVED_MODEL_ID
      ? "show"
      : undefined;
  }
  if (captured.method === "POST" && captured.path === "/api/generate") {
    const parsed = RECORD_SCHEMA.safeParse(captured.body);
    return parsed.success &&
      _hasExactKeys({
        record: parsed.data,
        expectedKeys: ["model", "stream", "keep_alive"],
      }) &&
      parsed.data["model"] === OBSERVED_MODEL_ID &&
      parsed.data["stream"] === false &&
      parsed.data["keep_alive"] === "10m"
      ? "generate"
      : undefined;
  }
  if (captured.method === "POST" && captured.path === "/v1/chat/completions") {
    return RECORD_SCHEMA.safeParse(captured.body).success ? "chat" : undefined;
  }
  return undefined;
}

/** Builds the default response for one of the four Ollama control endpoints. */
function _buildDefaultControlResponse(
  options: Readonly<{
    endpoint: Exclude<EndpointKey, "chat">;
    state: MutableServerState;
  }>,
): CliEndpointResponse {
  const { endpoint, state } = options;
  if (endpoint === "tags") {
    return { status: 200, body: createObservedTagsPayload() };
  }
  if (endpoint === "show") {
    return { status: 200, body: createObservedShowPayload() };
  }
  if (endpoint === "ps") {
    const models = state.isLoaded
      ? [
          createSyntheticResidentRow({
            expires_at: new Date(state.expiresAtMs).toISOString(),
          }),
        ]
      : [];
    return { status: 200, body: createSyntheticPsPayload(models) };
  }
  state.isLoaded = true;
  state.expiresAtMs = Date.now() + RENEWED_LEASE_MS;
  return {
    status: 200,
    body: createSyntheticAcquirePayload({
      created_at: new Date().toISOString(),
    }),
  };
}

/** Dispatches a validated request to an endpoint override or default reply. */
async function _dispatchValidEndpoint(
  options: Readonly<DispatchValidEndpointOptions>,
): Promise<void> {
  const { endpoint, captured, response, state, sinkUrl } = options;
  if (endpoint === "chat") {
    state.chatRequests.push(captured);
  } else {
    state.requests.push(captured);
  }
  const callIndex = state.callCounts[endpoint];
  state.callCounts[endpoint] = callIndex + 1;
  const override = await state.handlers[endpoint]?.(captured, {
    sinkUrl,
    callIndex,
  });
  if (override !== undefined) {
    await _writeCustomResponse({ response, custom: override });
    return;
  }
  if (endpoint === "chat") {
    writeDefaultChatResponse({
      response,
      body: captured.body,
      replyText: state.replyText,
    });
    return;
  }
  await _writeCustomResponse({
    response,
    custom: _buildDefaultControlResponse({ endpoint, state }),
  });
}

/** Handles one HTTP request on the fixture's primary fake Ollama server. */
async function _onOllamaRequest(
  options: Readonly<OllamaRequestOptions>,
): Promise<void> {
  const rawBody = await _readRequestBody(options.request);
  const parsedBody = parseJsonBody(rawBody);
  const captured: CliHttpRequest = {
    method: options.request.method ?? "GET",
    path: options.request.url ?? "/",
    rawBody,
    body: parsedBody.ok ? parsedBody.value : rawBody,
  };
  const endpoint = parsedBody.ok ? _matchValidEndpoint(captured) : undefined;
  if (endpoint === undefined) {
    options.state.unexpectedRequests.push(captured);
    options.state.requests.push(captured);
    options.response.writeHead(400, { "content-type": "application/json" });
    options.response.end(JSON.stringify({ error: "unexpected request" }));
    return;
  }
  await _dispatchValidEndpoint({
    endpoint,
    captured,
    response: options.response,
    state: options.state,
    sinkUrl: options.sinkUrl,
  });
}

/** Binds an HTTP server to `127.0.0.1` on an ephemeral port. */
async function _listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Loopback test server failed to bind a TCP port.");
  }
  return address.port;
}

/** Creates an empty call-count map for the server's five endpoints. */
function _createEmptyCallCounts(): MutableServerState["callCounts"] {
  return { tags: 0, show: 0, ps: 0, generate: 0, chat: 0 };
}

/** Creates initial mutable server state for a new fixture instance. */
export function createInitialServerState(
  options: Readonly<CreateCliFixtureOptions>,
): MutableServerState {
  const initialResident = options.initialResident ?? "warm";
  return {
    isLoaded: initialResident === "warm",
    expiresAtMs: Date.now() + DEFAULT_WARM_LEASE_MS,
    replyText: options.replyText ?? "OK",
    handlers: options.handlers ?? {},
    requests: [],
    chatRequests: [],
    unexpectedRequests: [],
    callCounts: _createEmptyCallCounts(),
  };
}

/** Resets server counters and optional resident state for a clean run. */
export function resetServerState(
  options: Readonly<{
    state: MutableServerState;
    initialResident: "warm" | "cold";
    handlers: Readonly<CliServerHandlers>;
  }>,
): void {
  const { state, initialResident, handlers } = options;
  state.isLoaded = initialResident === "warm";
  state.expiresAtMs = Date.now() + DEFAULT_WARM_LEASE_MS;
  state.handlers = handlers;
  state.requests = [];
  state.chatRequests = [];
  state.unexpectedRequests = [];
  state.callCounts = _createEmptyCallCounts();
}

/** Creates and binds the fixture's primary fake Ollama HTTP server. */
export async function startOllamaServer(
  options: Readonly<{ state: MutableServerState; sinkUrl: string }>,
): Promise<{ server: Server; port: number }> {
  const { state, sinkUrl } = options;
  const server = createServer((request, response) => {
    void _onOllamaRequest({ request, response, state, sinkUrl }).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500);
        response.end("internal error");
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });
  const port = await _listenLoopback(server);
  return { server, port };
}

/** Creates and binds the independent loopback redirect sink server. */
export async function startSinkServer(onHit: () => void): Promise<{
  server: Server;
  port: number;
  url: string;
}> {
  const server = createServer((_request, response) => {
    onHit();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ sinkReached: true }));
  });
  const port = await _listenLoopback(server);
  return { server, port, url: `http://127.0.0.1:${port}` };
}

/** Closes an HTTP server, stopping accepts before dropping open sockets. */
export function closeServer(server: Server): Promise<void> {
  const closing = new Promise<void>((resolvePromise) => {
    server.close(() => {
      resolvePromise();
    });
  });
  server.closeAllConnections?.();
  return closing;
}
