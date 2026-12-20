import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isRecord } from "../shared/fsNoFollow.ts";
import type { CapturedRequest, FakeOllamaServer } from "./probeTypes.ts";

const PRESCRIBED_MODEL_ID = "inkling-2-mini-128k" as const;
const PRESCRIBED_TAG_NAME = `${PRESCRIBED_MODEL_ID}:latest` as const;
const PRESCRIBED_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0" as const;
const OBSERVED_INSTALLED_SIZE = 20_188_097_699;
const SYNTHETIC_LOADED_SIZE = 22 * 2 ** 30;
const PRESCRIBED_CONTEXT_LENGTH = 131_072;
const LONG_LIVED_LEASE_MS = 30 * 60_000;
const RENEWED_LEASE_MS = 10 * 60_000;

type ChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type FakeOllamaState = {
  hasSeenCurrentShow: boolean;
  isResidentLoaded: boolean;
  residentExpiresAtMs: number;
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

/** Checks that a record contains exactly the expected keys. */
function _hasExactKeys(
  record: Readonly<Record<string, unknown>>,
  expectedKeys: readonly string[],
): boolean {
  const keys = Object.keys(record);
  return (
    keys.length === expectedKeys.length &&
    expectedKeys.every((key) => {
      return Object.hasOwn(record, key);
    })
  );
}

/** Writes a JSON HTTP response with the given status code. */
function _writeJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

/** Computes legacy fixed usage or current-Magpie body-derived usage. */
function _buildChatUsage(body: unknown, isCurrentClient: boolean): ChatUsage {
  if (!isCurrentClient || !isRecord(body)) {
    return { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
  }
  const promptTokens = Math.max(
    1,
    Math.ceil(
      Array.from(
        JSON.stringify({ messages: body["messages"], tools: body["tools"] }),
      ).length / 4,
    ),
  );
  return {
    prompt_tokens: promptTokens,
    completion_tokens: 2,
    total_tokens: promptTokens + 2,
  };
}

/** Writes a non-streaming JSON chat completion response. */
function _writeJsonChat(options: {
  response: ServerResponse;
  replyText: string;
  usage: Readonly<ChatUsage>;
}): void {
  _writeJson(options.response, 200, {
    id: "chatcmpl-probe",
    object: "chat.completion",
    created: 0,
    model: PRESCRIBED_MODEL_ID,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: options.replyText },
        finish_reason: "stop",
      },
    ],
    usage: options.usage,
  });
}

/** Writes an OpenAI-compatible SSE or JSON chat completion response. */
function _writeChatResponse(options: {
  response: ServerResponse;
  body: unknown;
  replyText: string;
  isCurrentClient: boolean;
}): void {
  const usage = _buildChatUsage(options.body, options.isCurrentClient);
  if (isRecord(options.body) && options.body["stream"] === false) {
    _writeJsonChat({
      response: options.response,
      replyText: options.replyText,
      usage,
    });
    return;
  }
  options.response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const baseChunk = {
    id: "chatcmpl-probe",
    object: "chat.completion.chunk",
    created: 0,
    model: PRESCRIBED_MODEL_ID,
  };
  const firstChunk = {
    ...baseChunk,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: options.replyText },
        finish_reason: null,
      },
    ],
  };
  const secondChunk = {
    ...baseChunk,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage,
  };
  options.response.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
  options.response.write(`data: ${JSON.stringify(secondChunk)}\n\n`);
  options.response.end("data: [DONE]\n\n");
}

/** Parses an optional JSON HTTP request body without throwing. */
function _parseOptionalJson(rawBody: string): unknown {
  if (rawBody === "") {
    return undefined;
  }
  try {
    return JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
}

/** Builds the enriched `/api/tags` payload for `modelAvailable`. */
function _buildTagsPayload(modelAvailable: boolean): Record<string, unknown> {
  if (!modelAvailable) {
    return { models: [] };
  }
  return {
    models: [
      {
        name: PRESCRIBED_TAG_NAME,
        model: PRESCRIBED_TAG_NAME,
        size: OBSERVED_INSTALLED_SIZE,
        digest: PRESCRIBED_DIGEST,
        details: {
          family: "",
          quantization_level: "",
        },
      },
    ],
  };
}

/** Builds the observed Ollama 0.40.21 `/api/show` payload. */
function _buildShowPayload(): Record<string, unknown> {
  return {
    model_info: {
      "general.architecture": "inkling2_loop",
      "inkling2_loop.context_length": 1_048_576,
    },
    details: {
      family: "inkling2_loop",
      quantization_level: "nvfp4",
      runner: "mlx",
    },
    capabilities: ["completion", "vision", "tools", "thinking"],
    thinking: { default: "high" },
    parameters: "num_ctx                        131072",
  };
}

/** Builds the synthetic long-lived `/api/ps` resident payload. */
function _buildPsPayload(
  modelAvailable: boolean,
  state: Readonly<FakeOllamaState>,
): Record<string, unknown> {
  if (!modelAvailable || !state.isResidentLoaded) {
    return { models: [] };
  }
  return {
    models: [
      {
        name: PRESCRIBED_TAG_NAME,
        model: PRESCRIBED_TAG_NAME,
        digest: PRESCRIBED_DIGEST,
        size: SYNTHETIC_LOADED_SIZE,
        size_vram: SYNTHETIC_LOADED_SIZE,
        context_length: PRESCRIBED_CONTEXT_LENGTH,
        expires_at: new Date(state.residentExpiresAtMs).toISOString(),
        details: {
          family: "inkling2_loop",
          quantization_level: "nvfp4",
          runner: "mlx",
        },
      },
    ],
  };
}

/** Handles `POST /api/show` and marks current-client traffic on success. */
function _onShowRequest(options: {
  response: ServerResponse;
  parsed: unknown;
  modelAvailable: boolean;
  state: FakeOllamaState;
}): void {
  const { response, parsed, modelAvailable, state } = options;
  if (
    !isRecord(parsed) ||
    !_hasExactKeys(parsed, ["model"]) ||
    parsed["model"] !== PRESCRIBED_MODEL_ID
  ) {
    _writeJson(response, 400, { error: "unexpected show payload" });
    return;
  }
  if (!modelAvailable) {
    _writeJson(response, 404, { error: "model not found" });
    return;
  }
  state.hasSeenCurrentShow = true;
  _writeJson(response, 200, _buildShowPayload());
}

/** Handles exact finite `POST /api/generate` loads with refreshed expiry. */
function _onGenerateRequest(options: {
  response: ServerResponse;
  parsed: unknown;
  modelAvailable: boolean;
  state: FakeOllamaState;
}): void {
  const { response, parsed, modelAvailable, state } = options;
  const isValidBody =
    isRecord(parsed) &&
    _hasExactKeys(parsed, ["model", "stream", "keep_alive"]) &&
    parsed["model"] === PRESCRIBED_MODEL_ID &&
    parsed["stream"] === false &&
    parsed["keep_alive"] === "10m";
  if (!isValidBody) {
    _writeJson(response, 400, { error: "unexpected generate payload" });
    return;
  }
  if (!modelAvailable) {
    _writeJson(response, 404, { error: "model not found" });
    return;
  }
  state.isResidentLoaded = true;
  state.residentExpiresAtMs = Date.now() + RENEWED_LEASE_MS;
  _writeJson(response, 200, {
    model: PRESCRIBED_MODEL_ID,
    created_at: new Date().toISOString(),
    response: "",
    done: true,
    done_reason: "load",
  });
}

/** Dispatches a parsed fake Ollama request to its matching HTTP route. */
function _dispatchFakeOllamaRoute(options: {
  method: string;
  url: string;
  parsed: unknown;
  response: ServerResponse;
  modelAvailable: boolean;
  replyText: string;
  state: FakeOllamaState;
}): void {
  const { method, url, parsed, response, modelAvailable, replyText, state } =
    options;
  if (method === "GET" && url === "/api/tags") {
    _writeJson(response, 200, _buildTagsPayload(modelAvailable));
    return;
  }
  if (method === "POST" && url === "/api/show") {
    _onShowRequest({ response, parsed, modelAvailable, state });
    return;
  }
  if (method === "GET" && url === "/api/ps") {
    _writeJson(response, 200, _buildPsPayload(modelAvailable, state));
    return;
  }
  if (method === "POST" && url === "/api/generate") {
    _onGenerateRequest({ response, parsed, modelAvailable, state });
    return;
  }
  if (method === "POST" && url === "/v1/chat/completions") {
    _writeChatResponse({
      response,
      body: parsed,
      replyText,
      isCurrentClient: state.hasSeenCurrentShow,
    });
    return;
  }
  response.writeHead(404);
  response.end("not found");
}

/** Handles one HTTP request on the fake loopback Ollama server. */
async function _onFakeOllamaRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  requests: CapturedRequest[];
  modelAvailable: boolean;
  replyText: string;
  state: FakeOllamaState;
}): Promise<void> {
  const rawBody = await _readRequestBody(options.request);
  const parsed = _parseOptionalJson(rawBody);
  const method = options.request.method ?? "GET";
  const url = options.request.url ?? "/";
  options.requests.push({ method, url, rawBody, body: parsed });
  _dispatchFakeOllamaRoute({
    method,
    url,
    parsed,
    response: options.response,
    modelAvailable: options.modelAvailable,
    replyText: options.replyText,
    state: options.state,
  });
}

/** Starts an ephemeral loopback fake Ollama server on port 0. */
export async function startFakeOllama(options: {
  modelAvailable: boolean;
  replyText: string;
}): Promise<FakeOllamaServer> {
  const requests: CapturedRequest[] = [];
  const state: FakeOllamaState = {
    hasSeenCurrentShow: false,
    isResidentLoaded: options.modelAvailable,
    residentExpiresAtMs: Date.now() + LONG_LIVED_LEASE_MS,
  };
  const server: Server = createServer((request, response) => {
    void _onFakeOllamaRequest({
      request,
      response,
      requests,
      state,
      ...options,
    }).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500);
        response.end("internal error");
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fake Ollama server failed to bind a TCP port.");
  }
  return {
    port: address.port,
    requests,
    close: () => {
      return new Promise((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}
