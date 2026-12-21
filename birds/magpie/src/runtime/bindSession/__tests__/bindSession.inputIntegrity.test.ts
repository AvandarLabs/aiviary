import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import { createSessionOwner } from "../../session/session.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  bindSession,
} from "../bindSession.ts";
import type { FakeExtensionHarness } from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createAssistantMessage,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createStartedBindHarness,
  healthyReadiness,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import {
  buildExact10kPayload,
  buildUsageCounts,
  drivePhysicalPrimaryFetch,
  emitStreamChunks,
  emitVerifiedTurn,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _emitForeignStreamEvents(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
  }>,
): Promise<void> {
  const foreigns = [
    { provider: "openai", api: MAGPIE_MODEL.api, model: MAGPIE_MODEL.id },
    {
      provider: MAGPIE_MODEL.provider,
      api: "anthropic-messages",
      model: MAGPIE_MODEL.id,
    },
    {
      provider: MAGPIE_MODEL.provider,
      api: MAGPIE_MODEL.api,
      model: "other-model",
    },
  ];
  await foreigns.reduce(async (chain, bad) => {
    await chain;
    await options.ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        ...bad,
        data: { usage: { prompt_tokens: 1 } },
      },
      options.ctx,
    );
  }, Promise.resolve());
}

async function _emitStaleAttemptUsage(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
  }>,
): Promise<void> {
  await options.ext.emit(
    "provider_stream_event",
    {
      type: "provider_stream_event",
      provider: MAGPIE_MODEL.provider,
      api: MAGPIE_MODEL.api,
      model: MAGPIE_MODEL.id,
      data: { usage: { prompt_tokens: "stale-bad-attempt" } },
    },
    options.ctx,
  );
  await options.ext.emit(
    "after_provider_response",
    { type: "after_provider_response", status: 200, headers: {} },
    options.ctx,
  );
}

describe("bindSession input integrity verification and truncation guards", () => {
  it("resets stale raw usage on after_provider_response, filters foreign stream events, and accepts cache split at 7001", async () => {
    const { owner, ext, ctxHandle } = await createStartedBindHarness({
      mode: "json",
    });
    await drivePhysicalPrimaryFetch({
      ext,
      ctx: ctxHandle.ctx,
      payload: buildExact10kPayload(),
    });
    await _emitStaleAttemptUsage({ ext, ctx: ctxHandle.ctx });
    await _emitForeignStreamEvents({ ext, ctx: ctxHandle.ctx });
    await emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 7001,
      chunkModels: [undefined, undefined],
    });
    const usage = buildUsageCounts({
      input: 5001,
      output: 4,
      cacheRead: 1500,
      cacheWrite: 500,
    });
    const result = await ext.emit(
      "message_end",
      {
        type: "message_end",
        message: createAssistantMessage({ stopReason: "length", usage }),
      },
      ctxHandle.ctx,
    );
    expect(result).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 7001/131072 · 22.0 GiB`,
    );
  });

  it("accepts a fully cached turn (input=0, cacheRead=10000) and updates footer", async () => {
    const { owner, ext, ctxHandle } = await createStartedBindHarness({
      mode: "json",
    });
    const usage = buildUsageCounts({ input: 0, output: 2, cacheRead: 10_000 });
    const accepted = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: buildExact10kPayload(),
      promptTokens: 10_000,
      messageOverrides: { usage },
    });
    expect(accepted).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 10000/131072 · 22.0 GiB`,
    );
  });

  it("blocks possible input truncation at exact shortfall boundary without echoing prompt text", async () => {
    const { owner, ext, ctxHandle, check, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "json" });
    const secret = "PRIVATE_UNIT_PROMPT_SENTINEL_777";
    const usage = buildUsageCounts({
      input: 5000,
      output: 5,
      cacheRead: 1500,
      cacheWrite: 500,
    });
    const replaced = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: buildExact10kPayload(secret),
      promptTokens: 7000,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "w1", name: "write", arguments: {} }],
        usage,
      },
    });
    expect(replaced).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    const reported = reportError.mock.calls[0]?.[0] as {
      message: string;
      fix: string;
    };
    expect(reported.message).toContain("possible input truncation");
    expect(reported.message).toContain("3000");
    expect(reported.message).not.toContain(secret);
    expect(reported.fix).toContain("shorter fresh session");
    expect(
      check.mock.calls.some(([r]) => {
        return r.phase === "complete";
      }),
    ).toBe(false);
  });

  it.each([
    {
      label: "missing final usage after null intermediate",
      frames: [{ choices: [{ delta: { content: "hi" } }], usage: null }],
      usage: {
        input: 0,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
      },
    },
    {
      label: "malformed raw usage",
      frames: [{ choices: [], usage: { prompt_tokens: "bad" } }],
      usage: {
        input: 100,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 102,
      },
    },
    {
      label: "conflicting raw vs reconstructed usage",
      frames: [
        {
          choices: [],
          usage: { prompt_tokens: 150, completion_tokens: 2 },
        },
      ],
      usage: {
        input: 100,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 102,
      },
    },
  ])(
    "rejects $label with input unverified diagnostics",
    async ({ frames, usage }) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return healthyReadiness();
      });
      const fakeDispatcher = createFakeDispatcher();
      const reportError = vi.fn();
      const ctxHandle = createFakeContext({ mode: "json" });
      const ext = createFakeExtension();

      const handle = trackHandle(
        bindSession({
          pi: ext.pi,
          owner,
          check,
          createDispatcher: () => {
            return fakeDispatcher.dispatcher;
          },
          reportError,
          onOneShotFailure: vi.fn(),
        }),
      );

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      await ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "verify usage" }],
          },
        },
        ctxHandle.ctx,
      );
      await ext.emit(
        "after_provider_response",
        { type: "after_provider_response", status: 200, headers: {} },
        ctxHandle.ctx,
      );
      await frames.reduce(async (chain, data) => {
        await chain;
        await ext.emit(
          "provider_stream_event",
          {
            type: "provider_stream_event",
            provider: MAGPIE_MODEL.provider,
            api: MAGPIE_MODEL.api,
            model: MAGPIE_MODEL.id,
            data,
          },
          ctxHandle.ctx,
        );
      }, Promise.resolve());

      const originalMessage = createAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
        usage: {
          ...usage,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
      });
      const replaced = await ext.emit(
        "message_end",
        { type: "message_end", message: originalMessage },
        ctxHandle.ctx,
      );

      expect(replaced).toEqual({
        message: {
          ...originalMessage,
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("input-unverified");
      const reported = reportError.mock.calls[0]?.[0] as {
        message: string;
        fix: string;
      };
      expect(reported.message).toContain("input unverified");
      expect(reported.message).toContain("131072");
      // Only start ran; post-chat complete() never executed.
      expect(check).toHaveBeenCalledTimes(1);
      await handle.dispose();
    },
  );
});
