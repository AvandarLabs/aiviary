import { expect } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { CHAT_COMPLETIONS_URL } from "../../chatTransport/chatTransport.ts";
import type {
  EmitVerifiedTurnOptions,
  FakeExtensionHarness,
} from "./bindSessionFixture.types.ts";
import { createAssistantMessage } from "./bindSessionHarnessHelpers.ts";

/** Asserts that a fetch response is a terminal 403 Magpie runtime block. */
export async function expectTerminalBlockResponse(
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

/** Posts a minimal single-user-message chat completions request. */
export function postSimpleChat(content: string): Promise<Response> {
  return globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    body: JSON.stringify({
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content }],
    }),
  });
}

/** Posts a chat completions payload with optional headers and drains body. */
export async function postChatPayload(
  options: Readonly<{
    payload: Readonly<Record<string, unknown>>;
    headers?: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(options.payload),
  });
  await response.text();
}

/** Sends a headerless auxiliary chat request and drains its body. */
export async function sendAuxChat(content: string): Promise<void> {
  await postChatPayload({
    payload: {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content }],
    },
  });
}

/** Emits before_provider_headers and sends a tagged auxiliary summary call. */
export async function sendTaggedSummary(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    content: string;
  }>,
): Promise<void> {
  const summaryHeaders: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers: summaryHeaders },
    options.ctx,
  );
  await postChatPayload({
    payload: {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: options.content }],
    },
    headers: summaryHeaders,
  });
}

/** Builds a chat payload whose serialized messages equal 40,000 characters. */
export function buildExact10kPayload(prefix = ""): {
  model: string;
  messages: Array<{ role: "user"; content: string }>;
} {
  const basePayload = { messages: [{ role: "user", content: "" }] };
  const baseLength = Array.from(JSON.stringify(basePayload)).length;
  return {
    model: MAGPIE_MODEL.id,
    messages: [
      {
        role: "user",
        content: `${prefix}${"a".repeat(40_000 - baseLength - prefix.length)}`,
      },
    ],
  };
}

/** Builds an assistant usage count record with zeroed cost fields. */
export function buildUsageCounts(
  options: Readonly<{
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  }>,
): Record<string, unknown> {
  const cacheRead = options.cacheRead ?? 0;
  const cacheWrite = options.cacheWrite ?? 0;
  return {
    input: options.input,
    output: options.output,
    cacheRead,
    cacheWrite,
    totalTokens: options.input + options.output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Emits header and request hooks for a primary turn. */
export async function prepareTaggedPrimary(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    payload: Readonly<Record<string, unknown>>;
  }>,
): Promise<Record<string, string>> {
  const primaryHeaders: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers: primaryHeaders },
    options.ctx,
  );
  await options.ext.emit(
    "before_provider_request",
    { type: "before_provider_request", payload: options.payload },
    options.ctx,
  );
  return primaryHeaders;
}

/** Prepares headers, request hook, and executes the physical primary fetch. */
export async function drivePhysicalPrimaryFetch(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    payload: Readonly<Record<string, unknown>>;
    outgoingPayload?: Readonly<Record<string, unknown>>;
    stripHeader?: boolean;
  }>,
): Promise<void> {
  const headers: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers },
    options.ctx,
  );
  if (options.stripHeader === true) {
    delete headers["x-magpie-turn-correlation"];
  }
  await options.ext.emit(
    "before_provider_request",
    { type: "before_provider_request", payload: options.payload },
    options.ctx,
  );
  const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(options.outgoingPayload ?? options.payload),
  });
  await response.text();
}

/** Emits synthetic stream chunks ending with prompt_tokens usage. */
export async function emitStreamChunks(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    promptTokens: number;
    chunkModels: ReadonlyArray<string | undefined>;
  }>,
): Promise<void> {
  const { ext, ctx, promptTokens, chunkModels } = options;
  await chunkModels.reduce(async (chain, chunkModel, index) => {
    await chain;
    const isLast = index === chunkModels.length - 1;
    const data: Record<string, unknown> = isLast
      ? {
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 5,
            total_tokens: promptTokens + 5,
          },
        }
      : { choices: [{ delta: { content: "hi" } }], usage: null };
    if (chunkModel !== undefined) {
      data["model"] = chunkModel;
    }
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data,
      },
      ctx,
    );
  }, Promise.resolve());
}

/** Emits after_provider_response, stream chunks, and assistant message_end. */
export async function finishResponseAndMessageEnd(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    promptTokens: number;
    chunkModels?: ReadonlyArray<string | undefined>;
    messageOverrides?: Readonly<Record<string, unknown>>;
  }>,
): Promise<unknown> {
  await options.ext.emit(
    "after_provider_response",
    { type: "after_provider_response", status: 200, headers: {} },
    options.ctx,
  );
  await emitStreamChunks({
    ext: options.ext,
    ctx: options.ctx,
    promptTokens: options.promptTokens,
    chunkModels: options.chunkModels ?? [undefined],
  });
  return await options.ext.emit(
    "message_end",
    {
      type: "message_end",
      message: createAssistantMessage(options.messageOverrides),
    },
    options.ctx,
  );
}

/** Drives a complete verified turn from headers/fetch through message_end. */
export async function emitVerifiedTurn(
  options: Readonly<EmitVerifiedTurnOptions>,
): Promise<unknown> {
  const promptTokens = options.promptTokens ?? 100;
  const payload = options.payload ?? {
    model: MAGPIE_MODEL.id,
    messages: [{ role: "user", content: options.content ?? "turn" }],
  };
  await drivePhysicalPrimaryFetch({
    ext: options.ext,
    ctx: options.ctx,
    payload,
    outgoingPayload: options.outgoingPayload,
    stripHeader: options.stripHeader,
  });
  await options.ext.emit(
    "after_provider_response",
    { type: "after_provider_response", status: 200, headers: {} },
    options.ctx,
  );
  await emitStreamChunks({
    ext: options.ext,
    ctx: options.ctx,
    promptTokens,
    chunkModels: options.chunkModels ?? [undefined],
  });
  const baseMessage = createAssistantMessage(options.messageOverrides);
  const overridesUsage = options.messageOverrides?.["usage"] as
    | Record<string, unknown>
    | undefined;
  const usage = overridesUsage ?? {
    ...(baseMessage["usage"] as Record<string, unknown>),
    input: promptTokens,
    totalTokens: promptTokens + 5,
  };
  return await options.ext.emit(
    "message_end",
    { type: "message_end", message: { ...baseMessage, usage } },
    options.ctx,
  );
}
