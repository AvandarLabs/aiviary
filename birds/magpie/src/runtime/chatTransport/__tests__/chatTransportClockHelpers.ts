import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
} from "../../__tests__/observations.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../../readiness/readiness.ts";
import type {
  SessionClock,
  SessionTimerHandle,
} from "../../session/session.ts";
import { CHAT_COMPLETIONS_URL } from "../chatTransport.ts";
import type {
  Deferred,
  WriteSseOptions,
} from "./chatTransportFixture.types.ts";

/** Creates an externally controllable deferred promise for async tests. */
export function createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Creates a deterministic session clock with no real timers running. */
export function createPassiveClock(): SessionClock {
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
export function createManualTimerClock(): {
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
export function createControlledSseStream(): {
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
export function createStalledStreamRequest(signal?: AbortSignal): Request {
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
export function settleOrStall(promise: Promise<unknown>): Promise<string> {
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
export function createHealthySnapshot(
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
export function healthyReadiness(): ReadinessResult {
  return { ok: true, value: createHealthySnapshot() };
}

/** Builds a drift failure `ReadinessResult` for retry-drift tests. */
export function driftFailureReadiness(): ReadinessResult {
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

/** Builds a realistic OpenAI-compatible SSE response string. */
export function buildSseBody(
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
export function writeSseResponse(options: Readonly<WriteSseOptions>): void {
  const body = buildSseBody({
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
export function buildChatPayload(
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

/** Creates an open SSE 200 response with one initial empty data chunk. */
export function createSseResponseWithInitialChunk(): Response {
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

/** Builds a JSON POST `RequestInit` with optional extra headers. */
export function buildJsonPostInit(
  payload: Readonly<Record<string, unknown>>,
  extraHeaders?: Readonly<Record<string, string>>,
): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(payload),
  };
}
