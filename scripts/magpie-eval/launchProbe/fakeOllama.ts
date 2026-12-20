import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isRecord } from "../shared/fsNoFollow.ts";
import type { CapturedRequest, FakeOllamaServer } from "./probeTypes.ts";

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

/** Writes a non-streaming JSON chat completion response. */
function _writeJsonChat(response: ServerResponse, replyText: string): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      id: "chatcmpl-probe",
      object: "chat.completion",
      created: 0,
      model: "inkling-2-mini-128k",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: replyText },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
  );
}

/** Writes an OpenAI-compatible SSE or JSON chat completion response. */
function _writeChatResponse(
  response: ServerResponse,
  body: unknown,
  replyText: string,
): void {
  if (isRecord(body) && body["stream"] === false) {
    _writeJsonChat(response, replyText);
    return;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const baseChunk = {
    id: "chatcmpl-probe",
    object: "chat.completion.chunk",
    created: 0,
    model: "inkling-2-mini-128k",
  };
  const firstChunk = {
    ...baseChunk,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: replyText },
        finish_reason: null,
      },
    ],
  };
  const secondChunk = {
    ...baseChunk,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
  response.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
  response.write(`data: ${JSON.stringify(secondChunk)}\n\n`);
  response.end("data: [DONE]\n\n");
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

/** Handles one HTTP request on the fake loopback Ollama server. */
async function _onFakeOllamaRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  requests: CapturedRequest[];
  modelAvailable: boolean;
  replyText: string;
}): Promise<void> {
  const { request, response, requests, modelAvailable, replyText } = options;
  const rawBody = await _readRequestBody(request);
  const parsed = _parseOptionalJson(rawBody);
  const method = request.method ?? "GET";
  const url = request.url ?? "/";
  requests.push({ method, url, rawBody, body: parsed });
  if (method === "GET" && url === "/api/tags") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: modelAvailable ? [{ name: "inkling-2-mini-128k:latest" }] : [],
      }),
    );
    return;
  }
  if (method === "POST" && url === "/v1/chat/completions") {
    _writeChatResponse(response, parsed, replyText);
    return;
  }
  response.writeHead(404);
  response.end("not found");
}

/** Starts an ephemeral loopback fake Ollama server on port 0. */
export async function startFakeOllama(options: {
  modelAvailable: boolean;
  replyText: string;
}): Promise<FakeOllamaServer> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((request, response) => {
    void _onFakeOllamaRequest({
      request,
      response,
      requests,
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
