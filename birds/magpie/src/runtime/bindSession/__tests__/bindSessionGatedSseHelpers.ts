import { expect } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession.ts";
import type {
  FinalAssistantOutcome,
  GatedFinishHarnessOptions,
  GatedFinishScenarioOptions,
  GatedFinishScenarioResult,
  GatedSseOptions,
  RealProviderHarness,
} from "./bindSessionFixture.types.ts";
import { createDeferred } from "./bindSessionHarnessHelpers.ts";
import {
  createRealProviderHarness,
  createSseChatResponse,
  emitMessageEndAndReadFinal,
  issueTaggedPrimaryHeaders,
  runRealProviderAttempt,
} from "./bindSessionRealProviderHelpers.ts";

type EnqueueGatedSseTailOptions = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  usageChunk: string | undefined;
  onChunkDelivered: () => void;
  cleanup: () => void;
};

type StartGatedSseOptions = {
  streamOptions: Readonly<GatedSseOptions>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  isStreamClosed: () => boolean;
  cleanup: () => void;
  setOnAbort: (handler: () => void) => void;
};

/** Builds an SSE finish chunk with custom delta, model, and finish_reason. */
export function buildFinishSseChunk(
  options: Readonly<{
    model?: string;
    delta: Readonly<Record<string, unknown>>;
    finishReason: "stop" | "tool_calls";
  }>,
): string {
  return `data: ${JSON.stringify({
    id: "cmpl-gated",
    object: "chat.completion.chunk",
    model: options.model ?? MAGPIE_MODEL.id,
    choices: [
      {
        index: 0,
        delta: options.delta,
        finish_reason: options.finishReason,
      },
    ],
  })}\n\n`;
}

/** Builds an SSE usage chunk carrying the given prompt token count. */
export function buildUsageSseChunk(promptTokens: number): string {
  return `data: ${JSON.stringify({
    id: "cmpl-gated",
    object: "chat.completion.chunk",
    model: MAGPIE_MODEL.id,
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: 5,
      total_tokens: promptTokens + 5,
    },
  })}\n\n`;
}

function _enqueueGatedSseTail(
  options: Readonly<EnqueueGatedSseTailOptions>,
): void {
  if (options.usageChunk !== undefined) {
    options.onChunkDelivered();
    options.controller.enqueue(options.encoder.encode(options.usageChunk));
  }
  options.controller.enqueue(options.encoder.encode("data: [DONE]\n\n"));
  options.cleanup();
  options.controller.close();
}

function _startGatedSseStream(options: Readonly<StartGatedSseOptions>): void {
  const encoder = new TextEncoder();
  const { signal } = options.streamOptions;
  const onAbort = (): void => {
    if (!options.isStreamClosed()) {
      options.cleanup();
      options.controller.error(signal?.reason);
    }
  };
  options.setOnAbort(onAbort);
  if (signal?.aborted) {
    onAbort();
    return;
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  options.streamOptions.onChunkDelivered();
  options.controller.enqueue(encoder.encode(options.streamOptions.finishChunk));
  void options.streamOptions.releaseUsage.then(() => {
    if (options.isStreamClosed()) {
      return;
    }
    if (signal?.aborted) {
      onAbort();
      return;
    }
    _enqueueGatedSseTail({
      controller: options.controller,
      encoder,
      usageChunk: options.streamOptions.usageChunk,
      onChunkDelivered: options.streamOptions.onChunkDelivered,
      cleanup: options.cleanup,
    });
  });
}

function _createGatedSseResponse(options: Readonly<GatedSseOptions>): Response {
  let isClosed = false;
  let onAbort = (): void => {};
  const cleanup = (): void => {
    isClosed = true;
    options.signal?.removeEventListener("abort", onAbort);
  };
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      _startGatedSseStream({
        streamOptions: options,
        controller,
        isStreamClosed: () => {
          return isClosed;
        },
        cleanup,
        setOnAbort: (handler) => {
          onAbort = handler;
        },
      });
    },
    cancel: cleanup,
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function _createGatedFinishHarness(
  options: Readonly<GatedFinishHarnessOptions>,
) {
  const releaseUsage = createDeferred<void>();
  let deliveredChunks = 0;
  let attemptCount = 0;
  const harness = await createRealProviderHarness({
    mode: "rpc",
    baseFetch: async (_input, init) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return _createGatedSseResponse({
          finishChunk: options.finishChunk,
          usageChunk: options.usageChunk,
          releaseUsage: releaseUsage.promise,
          signal: init?.signal ?? undefined,
          onChunkDelivered: () => {
            deliveredChunks += 1;
          },
        });
      }
      return createSseChatResponse(options.followUpPromptTokens ?? 100);
    },
  });
  return {
    harness,
    releaseUsage,
    getDeliveredChunks: () => {
      return deliveredChunks;
    },
  };
}

/** Runs a real-provider turn whose usage SSE frame is gated behind a latch. */
export async function runGatedFinishScenario(
  options: Readonly<GatedFinishScenarioOptions>,
): Promise<GatedFinishScenarioResult> {
  const { harness, releaseUsage, getDeliveredChunks } =
    await _createGatedFinishHarness({
      finishChunk: options.finishChunk,
      usageChunk: options.usageChunk,
    });
  const runAbort = new AbortController();
  harness.ctxHandle.setSignal(runAbort.signal);
  if (options.shouldLinkContextAbort === true) {
    harness.ctxHandle.abort.mockImplementation(() => {
      runAbort.abort();
    });
  }
  const headers = await issueTaggedPrimaryHeaders(harness);
  const providerMessage = await runRealProviderAttempt({
    harness,
    prompt: options.prompt,
    headers,
    maxRetries: 3,
    signal: options.signalMode === "linked" ? runAbort.signal : undefined,
    onStreamChunk: () => {
      if (options.shouldAbortOnChunk === true) {
        runAbort.abort();
      }
      releaseUsage.resolve();
    },
  });
  const finalAssistant = await emitMessageEndAndReadFinal({
    harness,
    providerMessage,
    aborted: options.aborted,
  });
  return {
    harness,
    runAbort,
    providerMessage,
    finalAssistant,
    deliveredChunks: getDeliveredChunks(),
  };
}

/** Asserts that a gated-finish scenario blocked the assistant and latched. */
export async function expectBlockedGatedFinishOutcome(
  options: Readonly<{
    harness: Readonly<RealProviderHarness>;
    finalAssistant: Readonly<FinalAssistantOutcome>;
    expectedCode: string;
  }>,
): Promise<void> {
  expect(options.finalAssistant).toMatchObject({
    stopReason: "error",
    content: [],
    errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
  });
  expect(options.harness.owner.getFailure()?.code).toBe(options.expectedCode);
  expect(
    await options.harness.ext.emit(
      "input",
      { type: "input", text: "blocked follow up" },
      options.harness.ctxHandle.ctx,
    ),
  ).toEqual({ action: "handled" });
}
