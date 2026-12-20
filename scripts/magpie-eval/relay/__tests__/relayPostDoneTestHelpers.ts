import type { Server } from "node:http";
import type { Socket } from "node:net";
import { createMeter } from "../../meter/meter.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import type { RelayState } from "../relayTypes.ts";
import { getLocalUpstreamFromUrl } from "../upstream.ts";
import { startFakeUpstream } from "./relayTestHelpers.ts";
import type { FakeUpstream } from "./relayTestHelpers.ts";

const FOLLOW_UP_SSE_BODY =
  'data: {"choices":[{"delta":{"content":"step2"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":140,"completion_tokens":15}}\n\ndata: [DONE]\n\n';

/** Reads an HTTP response body until `needle` appears, then cancels reader. */
export async function readUntilAndCancel(
  response: Response,
  needle: string,
): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  return text;
}

/** Builds a valid follow-up turn body matching `LATER_TURN_REQUEST_SCHEMA`. */
export function buildFollowUpBody(): string {
  return JSON.stringify({
    model: "inkling-2-mini-128k",
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_tokens: 4096,
    messages: [
      { role: "user", content: "Start." },
      { role: "assistant", content: "step1" },
      { role: "user", content: "Continue." },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file.",
          parameters: { type: "object" },
        },
      },
    ],
  });
}

/** Starts a fake upstream that holds Request 1 open after flushing chunks. */
export async function startPostDoneHoldUpstream(
  firstChunks: readonly string[],
): Promise<{
  upstream: FakeUpstream;
  firstFlushed: Promise<void>;
  releaseFirstEof: () => void;
  events: string[];
}> {
  const events: string[] = [];
  let notifyFlushed: (() => void) | undefined;
  let releaseFirstEof: (() => void) | undefined;
  const firstFlushed = new Promise<void>((resolvePromise) => {
    notifyFlushed = resolvePromise;
  });
  let requestCount = 0;
  const upstream = await startFakeUpstream(async (_req, _body, response) => {
    requestCount += 1;
    const callNumber = requestCount;
    events.push(`start:${callNumber}`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (callNumber === 1) {
      firstChunks.forEach((chunk) => {
        response.write(chunk);
      });
      notifyFlushed?.();
      await new Promise<void>((resolvePromise) => {
        releaseFirstEof = resolvePromise;
      });
      events.push("end:1");
      response.end();
      return;
    }
    response.end(FOLLOW_UP_SSE_BODY);
    events.push(`end:${callNumber}`);
  });
  return {
    upstream,
    firstFlushed,
    releaseFirstEof: () => {
      releaseFirstEof?.();
    },
    events,
  };
}

/** Starts a fake upstream flushing `[DONE]` followed by a trailing comment. */
export async function startTrailingCommentUpstream(): Promise<{
  upstream: FakeUpstream;
  commentFlushed: Promise<void>;
  releaseEof: () => void;
}> {
  let notifyCommentFlushed: (() => void) | undefined;
  let releaseEof: (() => void) | undefined;
  const commentFlushed = new Promise<void>((resolvePromise) => {
    notifyCommentFlushed = resolvePromise;
  });
  const upstream = await startFakeUpstream(async (_req, _body, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    );
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 20);
    });
    response.write(": trailing-comment\n\n");
    notifyCommentFlushed?.();
    await new Promise<void>((resolvePromise) => {
      releaseEof = resolvePromise;
    });
    response.end();
  });
  return {
    upstream,
    commentFlushed,
    releaseEof: () => {
      releaseEof?.();
    },
  };
}

/** Creates a minimal `RelayState` for direct `handleChatRequest` tests. */
export async function createRelayTestState(options: {
  upstreamUrl: URL;
  endEvents?: RelayRequestEndEvent[];
  drainTimeoutMs?: number;
}): Promise<RelayState> {
  return {
    pinned: await getLocalUpstreamFromUrl(options.upstreamUrl),
    options: {
      upstream: options.upstreamUrl,
      arm: "bare-pi",
      drainTimeoutMs: options.drainTimeoutMs,
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        options.endEvents?.push(event);
      },
    },
    server: {} as Server,
    socketPath: undefined,
    authToken: undefined,
    clientSockets: new Set<Socket>(),
    activeChat: undefined,
    chatClaimed: false,
    pendingPostDoneWaiter: undefined,
    completedChatCount: 0,
    nextRequestOrdinal: 0,
    deliveryCut: false,
    closed: false,
    revokePromise: undefined,
  };
}

/** Feeds two normal pi assistant turns into `meter` and closes exit cleanly. */
export function recordTwoCleanPiTurns(
  meter: ReturnType<typeof createMeter>,
): void {
  const turns = [
    { id: "m1", input: 100, output: 20, stopReason: "toolUse" },
    { id: "m2", input: 140, output: 15, stopReason: "stop" },
  ] as const;
  turns.forEach((turn) => {
    meter.event(JSON.stringify({ type: "turn_start" }));
    meter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          id: turn.id,
          role: "assistant",
          stopReason: turn.stopReason,
          content: [{ type: "text", text: "ok" }],
          usage: {
            input: turn.input,
            cacheRead: 0,
            cacheWrite: 0,
            output: turn.output,
          },
        },
      }),
    );
  });
  meter.event(JSON.stringify({ type: "agent_end", messages: [] }));
  meter.recordProcessExit({
    exitCode: 0,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
    drainFailed: false,
  });
}
