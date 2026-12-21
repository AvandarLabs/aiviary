import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  bindSession,
} from "../bindSession.ts";
import type { BoundExtensionHandle } from "../bindSession.ts";
import type {
  FinalAssistantOutcome,
  RealProviderAttemptOptions,
  RealProviderCallbacks,
  RealProviderHarness,
  RealProviderMessage,
} from "./bindSessionFixture.types.ts";
import {
  createFakeDispatcher,
  createFakeExtension,
  healthyReadiness,
  startBoundSession,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";

/** Builds a minimal OpenAI SSE chat completion response with usage tokens. */
export function createSseChatResponse(promptTokens: number): Response {
  const chunks = [
    `data: ${JSON.stringify({
      id: "cmpl-sse",
      object: "chat.completion.chunk",
      model: MAGPIE_MODEL.id,
      choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "cmpl-sse",
      object: "chat.completion.chunk",
      model: MAGPIE_MODEL.id,
      choices: [],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: 5,
        total_tokens: promptTokens + 5,
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function _createRealProviderModel(): Promise<{
  modelRuntime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
}> {
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider(MAGPIE_MODEL.provider, {
    baseUrl: MAGPIE_MODEL.baseUrl,
    apiKey: MAGPIE_MODEL.apiKey,
    api: MAGPIE_MODEL.api,
    models: [
      {
        id: MAGPIE_MODEL.id,
        name: MAGPIE_MODEL.id,
        reasoning: true,
        input: [MAGPIE_MODEL.input],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: MAGPIE_MODEL.contextWindow,
        maxTokens: MAGPIE_MODEL.maxTokens,
        compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
      },
    ],
  });
  const model = modelRuntime.getModel(MAGPIE_MODEL.provider, MAGPIE_MODEL.id);
  if (model === undefined) {
    throw new Error("Expected prescribed Magpie model in ModelRuntime.");
  }
  return { modelRuntime, model };
}

function _installRealProviderBaseFetch(
  baseFetch: typeof fetch | undefined,
): number[] {
  const baseFetchCalls: number[] = [];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    baseFetchCalls.push(baseFetchCalls.length + 1);
    if (baseFetch !== undefined) {
      return await baseFetch(input, init);
    }
    return createSseChatResponse(100);
  }) as typeof fetch;
  return baseFetchCalls;
}

/** Creates a bound session wired to a real pi-ai ModelRuntime instance. */
export async function createRealProviderHarness(
  options: Readonly<{ mode?: "rpc" | "json"; baseFetch?: typeof fetch }> = {},
): Promise<RealProviderHarness> {
  const baseFetchCalls = _installRealProviderBaseFetch(options.baseFetch);
  const core = await startBoundSession({ mode: options.mode });
  const providerModel = await _createRealProviderModel();
  return {
    ...core,
    ...providerModel,
    baseFetchCalls,
  };
}

/** Builds pi-ai callbacks forwarding lifecycle hooks to the extension. */
export function createRealProviderCallbacks(
  harness: Readonly<RealProviderHarness>,
): RealProviderCallbacks {
  const { ext, ctxHandle } = harness;
  return {
    onPayload: async (payload: unknown): Promise<undefined> => {
      await ext.emit(
        "before_provider_request",
        { type: "before_provider_request", payload },
        ctxHandle.ctx,
      );
      return undefined;
    },
    onResponse: async (response: {
      status: number;
      headers: Record<string, string>;
    }): Promise<void> => {
      await ext.emit(
        "after_provider_response",
        { type: "after_provider_response", ...response },
        ctxHandle.ctx,
      );
    },
    onProviderStreamEvent: async (
      data: unknown,
      currentModel: { provider: string; api: string; id: string },
    ): Promise<void> => {
      await ext.emit(
        "provider_stream_event",
        {
          type: "provider_stream_event",
          provider: currentModel.provider,
          api: currentModel.api,
          model: currentModel.id,
          data,
        },
        ctxHandle.ctx,
      );
    },
  };
}

function _createRealProviderCallbacksWithChunkHook(
  options: Readonly<{
    harness: Readonly<RealProviderHarness>;
    onStreamChunk: (data: unknown) => void;
  }>,
) {
  const base = createRealProviderCallbacks(options.harness);
  return {
    ...base,
    onProviderStreamEvent: async (
      data: unknown,
      currentModel: { provider: string; api: string; id: string },
    ) => {
      await base.onProviderStreamEvent(data, currentModel);
      options.onStreamChunk(data);
    },
  };
}

/** Executes one completeSimple attempt through the real ModelRuntime. */
export async function runRealProviderAttempt(
  options: Readonly<RealProviderAttemptOptions>,
): Promise<RealProviderMessage> {
  const { harness, onStreamChunk } = options;
  const callbacks =
    onStreamChunk === undefined
      ? createRealProviderCallbacks(harness)
      : _createRealProviderCallbacksWithChunkHook({ harness, onStreamChunk });
  return await harness.modelRuntime.completeSimple(
    harness.model,
    {
      messages: [
        { role: "user", content: options.prompt, timestamp: FIXED_NOW_MS },
      ],
    },
    {
      apiKey: MAGPIE_MODEL.apiKey,
      headers: options.headers ? { ...options.headers } : undefined,
      maxRetries: options.maxRetries ?? 1,
      signal: options.signal,
      ...callbacks,
    },
  );
}

/** Wraps the active globalThis.fetch to count guarded fetch invocations. */
export function wrapGuardedFetchCounter(): () => number {
  let guardedAttempts = 0;
  const installedFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    guardedAttempts += 1;
    return installedFetch(input, init);
  }) as typeof fetch;
  return () => {
    return guardedAttempts;
  };
}

function _queueMicrotaskAbort(
  options: Readonly<{ controller: AbortController; offset: number }>,
): void {
  const step = (remaining: number): void => {
    if (remaining <= 0) {
      options.controller.abort(new Error("caller cancelled before classify"));
      return;
    }
    void Promise.resolve().then(() => {
      step(remaining - 1);
    });
  };
  step(options.offset);
}

/** Wraps fetch to count attempts and fire a microtask-delayed abort. */
export function wrapGuardedFetchWithMicrotaskAbort(
  options: Readonly<{ controller: AbortController; offset: number }>,
): () => number {
  let guardedAttempts = 0;
  const installedFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    guardedAttempts += 1;
    if (guardedAttempts === 1) {
      _queueMicrotaskAbort(options);
    }
    return installedFetch(input, init);
  }) as typeof fetch;
  return () => {
    return guardedAttempts;
  };
}

/** Asserts an ambiguous provider turn latches and blocks later hooks. */
export async function expectLatchedProviderOutcome(
  options: Readonly<{
    harness: Readonly<RealProviderHarness>;
    providerMessage: unknown;
  }>,
): Promise<void> {
  const { harness, providerMessage } = options;
  const { ctx } = harness.ctxHandle;
  const replacement = await harness.ext.emit(
    "message_end",
    { type: "message_end", message: providerMessage },
    ctx,
  );
  expect(replacement).toMatchObject({
    message: {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    },
  });
  await harness.ext.emit(
    "agent_settled",
    { type: "agent_settled", aborted: false },
    ctx,
  );
  expect(harness.owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
  expect(harness.handle.session.isReady()).toBe(false);
  expect(harness.reportError).toHaveBeenCalledTimes(1);
  expect(harness.ctxHandle.abort).toHaveBeenCalled();
  expect(
    await harness.ext.emit("input", { type: "input", text: "next" }, ctx),
  ).toEqual({ action: "handled" });
  expect(
    await harness.ext.emit(
      "tool_call",
      { type: "tool_call", toolName: "write" },
      ctx,
    ),
  ).toMatchObject({ block: true });
}

/** Emits message_end and agent_settled and returns the final message. */
export async function emitMessageEndAndReadFinal(
  options: Readonly<{
    harness: Readonly<RealProviderHarness>;
    providerMessage: Readonly<FinalAssistantOutcome>;
    aborted?: boolean;
  }>,
): Promise<FinalAssistantOutcome> {
  const replacement = (await options.harness.ext.emit(
    "message_end",
    { type: "message_end", message: options.providerMessage },
    options.harness.ctxHandle.ctx,
  )) as { message?: FinalAssistantOutcome } | undefined;
  await options.harness.ext.emit(
    "agent_settled",
    { type: "agent_settled", aborted: options.aborted ?? true },
    options.harness.ctxHandle.ctx,
  );
  return replacement?.message ?? options.providerMessage;
}

/** Binds a fresh replacement session sharing the harness owner and reporter. */
export function bindReplacementSession(
  harness: Readonly<RealProviderHarness>,
): BoundExtensionHandle {
  const nextExt = createFakeExtension();
  return trackHandle(
    bindSession({
      pi: nextExt.pi,
      owner: harness.owner,
      check: vi.fn(async () => {
        return healthyReadiness();
      }),
      createDispatcher: () => {
        return createFakeDispatcher().dispatcher;
      },
      reportError: harness.reportError,
    }),
  );
}

/** Emits before_provider_headers and returns populated primary turn headers. */
export async function issueTaggedPrimaryHeaders(
  harness: Readonly<RealProviderHarness>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  await harness.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers },
    harness.ctxHandle.ctx,
  );
  return headers;
}

/** Verifies a healthy follow-up turn succeeds on a recovered real provider. */
export async function expectFollowUpTurnSucceeds(
  harness: Readonly<RealProviderHarness>,
): Promise<void> {
  expect(
    await harness.ext.emit(
      "input",
      { type: "input", text: "follow up" },
      harness.ctxHandle.ctx,
    ),
  ).toEqual({ action: "continue" });
  harness.ctxHandle.setSignal(new AbortController().signal);
  const headers = await issueTaggedPrimaryHeaders(harness);
  const followUp = await runRealProviderAttempt({
    harness,
    prompt: "healthy follow up turn",
    headers,
    maxRetries: 3,
  });
  expect(followUp.stopReason).toBe("stop");
  expect(
    await harness.ext.emit(
      "message_end",
      { type: "message_end", message: followUp },
      harness.ctxHandle.ctx,
    ),
  ).toBeUndefined();
  expect(harness.owner.getFailure()).toBeUndefined();
  expect(harness.handle.session.getSnapshot().lastVerifiedInput).toBe(100);
}
