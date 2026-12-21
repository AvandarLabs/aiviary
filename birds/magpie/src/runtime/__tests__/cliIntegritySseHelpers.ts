import type { ServerResponse } from "node:http";
import type { CliEndpointResponse } from "./cliFixture/cliFixture.types.ts";
import {
  buildSseChatFrames,
  createSseChatResponse,
  estimateChatPayloadTokens,
} from "./cliFixture/cliFixtureSseHelpers.ts";
import { createSyntheticAcquirePayload } from "./observations.ts";

/** Options for building a `write` marker tool-call SSE response. */
export type WriteMarkerSseOptions = {
  markerPath: string;
  markerContent: string;
  model?: string;
  text?: string;
  finishReason?: "stop" | "tool_calls" | "length";
  usage?: Readonly<Record<string, unknown>> | null;
  usagePlacement?: "final-frame" | "inline" | "omit";
  choiceUsage?: Readonly<Record<string, unknown>>;
  includeNullIntermediateUsage?: boolean;
};

/** Creates a deferred promise and resolver pair for coordinating streams. */
export function createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
} {
  let resolveDeferred!: (value: TValue) => void;
  const promise = new Promise<TValue>((resolveFn) => {
    resolveDeferred = resolveFn;
  });
  return { promise, resolve: resolveDeferred };
}

/** Builds a padded user prompt large enough to trigger relative thresholds. */
export function buildPaddedPrompt(
  options: Readonly<{ sentinel: string; tokenPadding: number }>,
): string {
  const chunk = "alpha beta gamma delta epsilon zeta eta theta ";
  const repeats = Math.ceil((options.tokenPadding * 4) / chunk.length);
  return `Write marker.txt. ${options.sentinel}\n${chunk.repeat(repeats)}\n`;
}

/** Creates an SSE response requesting a `write` tool call for `markerPath`. */
export function createWriteMarkerResponse(
  options: Readonly<WriteMarkerSseOptions>,
): CliEndpointResponse {
  return createSseChatResponse({
    model: options.model,
    text: options.text,
    toolCall: {
      id: "call_write_marker",
      name: "write",
      argumentsJson: JSON.stringify({
        path: options.markerPath,
        content: options.markerContent,
      }),
    },
    finishReason: options.finishReason ?? "tool_calls",
    includeNullIntermediateUsage: options.includeNullIntermediateUsage ?? true,
    choiceUsage: options.choiceUsage,
    usage: options.usage,
    usagePlacement: options.usagePlacement ?? "final-frame",
  });
}

/** Creates an SSE text reply whose reported prompt tokens match `body`. */
export function createFollowUpTextResponse(
  options: Readonly<{
    body: unknown;
    text: string;
    model?: string;
    finishReason?: "stop" | "length";
  }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    model: options.model,
    text: options.text,
    finishReason: options.finishReason ?? "stop",
    includeNullIntermediateUsage: true,
    usagePlacement: "final-frame",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 4,
      total_tokens: tokens + 4,
    },
  });
}

/** Writes standard HTTP 200 SSE headers onto an open `ServerResponse`. */
export function writeStreamingSseHeaders(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
}

/** Waits until either the client closes `response` or `release` resolves. */
export function waitUntilCloseOrRelease(
  options: Readonly<{ response: ServerResponse; release: Promise<void> }>,
): Promise<void> {
  return new Promise<void>((resolveWait) => {
    const onClose = (): void => {
      resolveWait();
    };
    options.response.once("close", onClose);
    void options.release.then(() => {
      options.response.removeListener("close", onClose);
      resolveWait();
    });
  });
}

/** Creates a paused SSE stream for testing mid-stream RPC abort recovery. */
export function createAbortStageResponse(
  options: Readonly<{
    tokens: number;
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    text: "PARTIAL_ABORT_STREAM",
    finishReason: "stop",
    includeNullIntermediateUsage: true,
    usage: {
      prompt_tokens: options.tokens,
      completion_tokens: 4,
      total_tokens: options.tokens + 4,
    },
  });
  return {
    status: 200,
    stream: async (response) => {
      writeStreamingSseHeaders(response);
      response.write(frames[0]);
      options.onDeltaSent();
      await waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    },
  };
}

/** Creates a paused truncated-usage write tool-call stream for RPC tests. */
export function createTruncateStageResponse(
  options: Readonly<{
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    toolCall: {
      id: "call_rpc_write_blocked",
      name: "write",
      argumentsJson: JSON.stringify({
        path: "marker.txt",
        content: "rpc-must-not-write\n",
      }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usage: { prompt_tokens: 1, completion_tokens: 12, total_tokens: 13 },
  });
  return {
    status: 200,
    stream: async (response) => {
      writeStreamingSseHeaders(response);
      response.write(frames[0]);
      response.write(frames[1]);
      options.onDeltaSent();
      await waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.write(frames[2]);
        response.end(frames[3]);
      }
    },
  };
}

/** Creates a `read` tool-call SSE response targeting `seed.txt`. */
export function createReadSeedSseResponse(
  options: Readonly<{ id: string; body: unknown }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    toolCall: {
      id: options.id,
      name: "read",
      argumentsJson: JSON.stringify({ path: "seed.txt" }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 10,
      total_tokens: tokens + 10,
    },
  });
}

/** Creates a gated `/api/generate` response for renewal-abort RPC tests. */
export function createDelayedRenewResponse(
  options: Readonly<{
    onStart: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  return {
    status: 200,
    stream: async (response) => {
      options.onStart();
      await waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            createSyntheticAcquirePayload({
              created_at: new Date().toISOString(),
            }),
          ),
        );
      }
    },
  };
}
