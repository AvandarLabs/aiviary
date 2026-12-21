import type { ServerResponse } from "node:http";
import { OBSERVED_MODEL_ID } from "../observations.ts";
import { RECORD_SCHEMA } from "./cliFixture.constants.ts";
import type {
  BuildSseChatFramesOptions,
  ChatUsage,
  CliEndpointResponse,
} from "./cliFixture.types.ts";

/** Builds indexed OpenAI SSE `tool_calls` entries preserving single-call default. */
function _buildSseToolCalls(
  sse: Readonly<BuildSseChatFramesOptions>,
): Array<Record<string, unknown>> | undefined {
  const sourceCalls =
    sse.toolCalls !== undefined
      ? sse.toolCalls
      : sse.toolCall !== undefined
        ? [sse.toolCall]
        : [];
  if (sourceCalls.length === 0) {
    return undefined;
  }
  return sourceCalls.map((toolCall, index) => {
    return {
      index,
      id: toolCall.id,
      type: "function",
      function: {
        name: toolCall.name,
        arguments: toolCall.argumentsJson,
      },
    };
  });
}

/** Builds the first assistant delta chunk for an OpenAI SSE chat stream. */
function _buildSseDeltaFrame(
  options: Readonly<{
    baseChunk: Readonly<Record<string, unknown>>;
    sse: Readonly<BuildSseChatFramesOptions>;
  }>,
): Record<string, unknown> {
  const toolCalls = _buildSseToolCalls(options.sse);
  const delta: Record<string, unknown> = {
    role: "assistant",
    ...(options.sse.thinking !== undefined
      ? { reasoning_content: options.sse.thinking }
      : {}),
    ...(options.sse.text !== undefined ? { content: options.sse.text } : {}),
    ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
  };
  return {
    ...options.baseChunk,
    choices: [{ index: 0, delta, finish_reason: null }],
    ...(options.sse.includeNullIntermediateUsage === true
      ? { usage: null }
      : {}),
  };
}

/** Builds the finish_reason chunk for an OpenAI SSE chat stream. */
function _buildSseFinishFrame(
  options: Readonly<{
    baseChunk: Readonly<Record<string, unknown>>;
    sse: Readonly<BuildSseChatFramesOptions>;
    usagePlacement: "final-frame" | "inline" | "omit";
  }>,
): Record<string, unknown> {
  const hasToolCalls =
    (options.sse.toolCalls !== undefined && options.sse.toolCalls.length > 0) ||
    options.sse.toolCall !== undefined;
  const finishReason =
    options.sse.finishReason ?? (hasToolCalls ? "tool_calls" : "stop");
  const choice: Record<string, unknown> = {
    index: 0,
    delta: {},
    finish_reason: finishReason,
    ...(options.sse.choiceUsage !== undefined
      ? { usage: options.sse.choiceUsage }
      : {}),
  };
  const inlineUsage =
    options.usagePlacement === "inline" && options.sse.usage !== undefined
      ? { usage: options.sse.usage }
      : options.sse.includeNullIntermediateUsage === true
        ? { usage: null }
        : {};
  return {
    ...options.baseChunk,
    choices: [choice],
    ...inlineUsage,
  };
}

/** Computes realistic input token counts from `{ messages, tools }`. */
function _computeChatUsage(body: unknown): ChatUsage {
  const promptTokens = estimateChatPayloadTokens(body);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: 2,
    total_tokens: promptTokens + 2,
  };
}

/** Writes an OpenAI-compatible non-streaming JSON chat completion response. */
function _writeJsonChatResponse(
  options: Readonly<{
    response: ServerResponse;
    replyText: string;
    usage: Readonly<ChatUsage>;
  }>,
): void {
  options.response.writeHead(200, { "content-type": "application/json" });
  options.response.end(
    JSON.stringify({
      id: "chatcmpl-cli-fixture",
      object: "chat.completion",
      created: 0,
      model: OBSERVED_MODEL_ID,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: options.replyText },
          finish_reason: "stop",
        },
      ],
      usage: options.usage,
    }),
  );
}

/** Writes an OpenAI-compatible SSE chat completion stream with final usage. */
function _writeSseChatResponse(
  options: Readonly<{
    response: ServerResponse;
    replyText: string;
    usage: Readonly<ChatUsage>;
  }>,
): void {
  const baseChunk = {
    id: "chatcmpl-cli-fixture",
    object: "chat.completion.chunk",
    created: 0,
    model: OBSERVED_MODEL_ID,
  };
  options.response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  options.response.write(
    `data: ${JSON.stringify({
      ...baseChunk,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: options.replyText },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  options.response.write(
    `data: ${JSON.stringify({
      ...baseChunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: options.usage,
    })}\n\n`,
  );
  options.response.end("data: [DONE]\n\n");
}

/** Parses a JSON body when present, returning `undefined` if empty. */
export function parseJsonBody(
  rawBody: string,
): { ok: true; value: unknown } | { ok: false } {
  if (rawBody === "") {
    return { ok: true, value: undefined };
  }
  try {
    const value: unknown = JSON.parse(rawBody);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/** Estimates local input tokens for a chat request body matching Magpie. */
export function estimateChatPayloadTokens(body: unknown): number {
  const record = RECORD_SCHEMA.safeParse(body);
  const serialized = JSON.stringify({
    messages: record.success ? record.data["messages"] : undefined,
    tools: record.success ? record.data["tools"] : undefined,
  });
  return Math.max(1, Math.ceil(Array.from(serialized).length / 4));
}

/** Builds formatted OpenAI SSE `data: ...` frames for controlled chat tests. */
export function buildSseChatFrames(
  options: Readonly<BuildSseChatFramesOptions> = {},
): string[] {
  const baseChunk = {
    id: "chatcmpl-cli-fixture",
    object: "chat.completion.chunk",
    created: 0,
    model: options.model ?? OBSERVED_MODEL_ID,
  };
  const usagePlacement = options.usagePlacement ?? "final-frame";
  const usageFrame =
    usagePlacement === "final-frame" && options.usage !== undefined
      ? `data: ${JSON.stringify({ ...baseChunk, choices: [], usage: options.usage })}\n\n`
      : undefined;
  return [
    `data: ${JSON.stringify(_buildSseDeltaFrame({ baseChunk, sse: options }))}\n\n`,
    `data: ${JSON.stringify(_buildSseFinishFrame({ baseChunk, sse: options, usagePlacement }))}\n\n`,
    usageFrame,
    options.includeDone !== false ? "data: [DONE]\n\n" : undefined,
  ].filter((frame): frame is string => {
    return frame !== undefined;
  });
}

/** Creates an SSE `CliEndpointResponse` from `BuildSseChatFramesOptions`. */
export function createSseChatResponse(
  options: Readonly<BuildSseChatFramesOptions> = {},
): CliEndpointResponse {
  return {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
    body: buildSseChatFrames(options).join(""),
  };
}

/** Writes an OpenAI-compatible JSON or SSE chat completion response. */
export function writeDefaultChatResponse(
  options: Readonly<{
    response: ServerResponse;
    body: unknown;
    replyText: string;
  }>,
): void {
  const usage = _computeChatUsage(options.body);
  const record = RECORD_SCHEMA.safeParse(options.body);
  if (record.success && record.data["stream"] === false) {
    _writeJsonChatResponse({
      response: options.response,
      replyText: options.replyText,
      usage,
    });
    return;
  }
  _writeSseChatResponse({
    response: options.response,
    replyText: options.replyText,
    usage,
  });
}
