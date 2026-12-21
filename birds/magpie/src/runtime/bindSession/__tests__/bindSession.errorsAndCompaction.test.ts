import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSessionOwner } from "../../session/session.ts";
import type { SessionOwner } from "../../session/session.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  bindSession,
} from "../bindSession.ts";
import type { BoundExtensionHandle } from "../bindSession.ts";
import type { FakeExtensionHarness } from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createAssistantMessage,
  createDeferred,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createStartedBindHarness,
  healthyReadiness,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import { emitVerifiedTurn } from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _emitOrdinaryTransportErrorTurn(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    content: string;
    errorMessage: string;
  }>,
): Promise<unknown> {
  await options.ext.emit(
    "before_provider_request",
    {
      type: "before_provider_request",
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: options.content }],
      },
    },
    options.ctx,
  );
  const errMsg = createAssistantMessage({
    stopReason: "error",
    content: [],
    errorMessage: options.errorMessage,
  });
  return await options.ext.emit(
    "message_end",
    { type: "message_end", message: errMsg },
    options.ctx,
  );
}

function _bindMinimalReplacement(owner: SessionOwner): BoundExtensionHandle {
  return trackHandle(
    bindSession({
      pi: createFakeExtension().pi,
      owner,
      check: vi.fn(async () => {
        return healthyReadiness();
      }),
      createDispatcher: () => {
        return createFakeDispatcher().dispatcher;
      },
      reportError: vi.fn(),
    }),
  );
}

describe("bindSession transport errors, compaction resets, and ownership checks", () => {
  it("clears ordinary transport errors on verified recovery and clears accounting on compaction", async () => {
    const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "json" });
    expect(
      await _emitOrdinaryTransportErrorTurn({
        ext,
        ctx: ctxHandle.ctx,
        content: "retry me",
        errorMessage: "Connection error.",
      }),
    ).toBeUndefined();
    expect(
      await emitVerifiedTurn({ ext, ctx: ctxHandle.ctx, content: "retry me" }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    handle.accounting.begin({
      messages: [{ role: "user", content: "stale before compact" }],
    });
    await ext.emit(
      "session_compact",
      { type: "session_compact", reason: "manual", willRetry: false },
      ctxHandle.ctx,
    );
    expect(
      handle.accounting.finish({ input: 10, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");
  });

  it("marks unrecovered one-shot transport error nonzero at agent_settled without latching", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "json" });
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "fail transport" }],
        },
      },
      ctxHandle.ctx,
    );
    const errMsg = createAssistantMessage({
      stopReason: "error",
      content: [],
      errorMessage: "socket hang up",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: errMsg },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("replaces a verified response with blocked error when ownership is superseded during session.complete() renewal", async () => {
    const completeDeferred = createDeferred<ReadinessResult>();
    const completeEntered = createDeferred<void>();
    const {
      owner,
      ext: firstExt,
      ctxHandle: firstCtx,
    } = await createStartedBindHarness({
      mode: "rpc",
      check: async (request) => {
        if (request.phase === "complete") {
          completeEntered.resolve();
          return await completeDeferred.promise;
        }
        return healthyReadiness();
      },
    });
    const messageEndPromise = emitVerifiedTurn({
      ext: firstExt,
      ctx: firstCtx.ctx,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      },
    });
    await completeEntered.promise;
    const secondHandle = _bindMinimalReplacement(owner);
    completeDeferred.resolve(healthyReadiness());
    expect(await messageEndPromise).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()).toBeUndefined();
    await secondHandle.dispose();
  });

  it("distinguishes cancellation from transport failure, preserves existing latches, clears on session_compact_failed, and blocks drifted assistant identity", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return healthyReadiness();
    });
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
    const onOneShotFailure = vi.fn();
    const ctxHandle = createFakeContext({ mode: "rpc" });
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
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Ordinary cancellation preserves aborted message, releases reservation,
    // does not latch, and never marks RPC one-shot failure.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "abort me" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: createAssistantMessage({
            stopReason: "aborted",
            content: [],
            errorMessage: "Request was aborted",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(onOneShotFailure).not.toHaveBeenCalled();

    // Failed compaction clears any pending accounting counts.
    handle.accounting.begin({
      messages: [{ role: "user", content: "before failed compact" }],
    });
    await ext.emit(
      "session_compact_failed",
      {
        type: "session_compact_failed",
        reason: "manual",
        aborted: false,
        willRetry: false,
        fromExtension: false,
      },
      ctxHandle.ctx,
    );
    expect(
      handle.accounting.finish({ input: 10, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Drifted assistant message identity latches even when ctx.model is locked.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "drift msg" }],
        },
      },
      ctxHandle.ctx,
    );
    const driftedAssistant = createAssistantMessage({
      provider: "openai",
      model: "gpt-4o",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: driftedAssistant },
        ctxHandle.ctx,
      ),
    ).toEqual({
      message: {
        ...driftedAssistant,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("model-lock-drift");

    // Subsequent ordinary error/aborted never erases an existing runtime latch.
    const lateError = createAssistantMessage({
      stopReason: "error",
      content: [],
      errorMessage: "late network error",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: lateError },
        ctxHandle.ctx,
      ),
    ).toEqual({
      message: {
        ...lateError,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("model-lock-drift");
    await handle.dispose();
  });
});
