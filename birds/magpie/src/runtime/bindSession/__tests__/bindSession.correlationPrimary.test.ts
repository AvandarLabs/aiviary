import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { CHAT_COMPLETIONS_URL } from "../../chatTransport/chatTransport.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession.ts";
import {
  cleanupBindSessionTest,
  createAssistantMessage,
  createStartedBindHarness,
} from "./bindSessionHarnessHelpers.ts";
import {
  buildUsageCounts,
  drivePhysicalPrimaryFetch,
  emitStreamChunks,
  emitVerifiedTurn,
  expectTerminalBlockResponse,
  finishResponseAndMessageEnd,
  postChatPayload,
  prepareTaggedPrimary,
  sendAuxChat,
  sendTaggedSummary,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession primary turn correlation and auxiliary isolation", () => {
  it("correlates primary turns via before_provider_headers so post-prep auxiliary calls never overwrite counts", async () => {
    const { owner, ext, ctxHandle, requests, check } =
      await createStartedBindHarness();
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    const primaryHeaders = await prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: largePrimary,
    });
    await sendAuxChat("tiny aux");
    await postChatPayload({ payload: largePrimary, headers: primaryHeaders });
    expect(requests[1]?.headers["x-magpie-turn-correlation"]).toBeUndefined();
    const replaced = await finishResponseAndMessageEnd({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10,
      messageOverrides: { usage: buildUsageCounts({ input: 10, output: 2 }) },
    });
    expect(replaced).toMatchObject({
      message: { stopReason: "error", content: [] },
    });
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "request" }),
    );
  });

  it("rejects ambiguous pre-fetch overlap without mutating counts when header correlation is absent", async () => {
    const { owner, ext, ctxHandle, requests } =
      await createStartedBindHarness();
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "p".repeat(40_000) }],
        },
      },
      ctxHandle.ctx,
    );
    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "ambiguous aux" }],
        }),
      }),
      /ambiguous|overlap/i,
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(ctxHandle.abort).toHaveBeenCalled();
  });

  it("aligns transformed correlated payloads while keeping mid-stream auxiliary calls isolated", async () => {
    const { owner, ext, ctxHandle, handle, requests } =
      await createStartedBindHarness();
    await drivePhysicalPrimaryFetch({
      ext,
      ctx: ctxHandle.ctx,
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "short" }],
      },
      outgoingPayload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "t".repeat(40_000) }],
      },
    });
    expect(requests[0]?.headers["x-magpie-turn-correlation"]).toBeUndefined();
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10_010,
      chunkModels: [undefined],
    });
    await sendAuxChat("mid-stream aux");
    const msg = createAssistantMessage({
      usage: buildUsageCounts({ input: 10_010, output: 4 }),
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: msg },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(10_010);
  });

  it("blocks assistant acceptance as input unverified when headers are filtered and payload is transformed", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness({ mode: "json" });
    const blocked = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "short" }],
      },
      outgoingPayload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "x".repeat(40_000) }],
      },
      stripHeader: true,
      promptTokens: 20,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      },
    });
    expect(blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("input-unverified");
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(
      await ext.emit("tool_call", { type: "tool_call" }, ctxHandle.ctx),
    ).toMatchObject({ block: true });
  });

  it("blocks header-filtered primary turns as input unverified even when outgoing payload matches prepared hash", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness({ mode: "json" });
    const blocked = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      stripHeader: true,
      promptTokens: 100,
    });
    expect(blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("input-unverified");
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("never credits a headerless identical-payload auxiliary response to the primary turn", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness({ mode: "json" });
    const sharedPayload = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "identical messages" }],
    };
    await ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: sharedPayload },
      ctxHandle.ctx,
    );
    await sendAuxChat("identical messages");
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 100,
      chunkModels: [undefined],
    });
    const blocked = await ext.emit(
      "message_end",
      { type: "message_end", message: createAssistantMessage() },
      ctxHandle.ctx,
    );
    expect(blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("input-unverified");
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("allows an overlapping compaction summary issued via before_provider_headers during a tagged primary turn", async () => {
    const { owner, ext, ctxHandle, handle, requests } =
      await createStartedBindHarness();
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    const primaryHeaders = await prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: largePrimary,
    });
    await sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "compaction before primary fetch",
    });
    await postChatPayload({ payload: largePrimary, headers: primaryHeaders });
    await sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "compaction during active primary",
    });
    expect(requests).toHaveLength(3);
    requests.forEach((request) => {
      expect(request.headers["x-magpie-turn-correlation"]).toBeUndefined();
    });
    const result = await finishResponseAndMessageEnd({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10_010,
      messageOverrides: {
        usage: buildUsageCounts({ input: 10_010, output: 4 }),
      },
    });
    expect(result).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(10_010);
  });

  it("blocks assistant message_end as input unverified when no physical primary response ran", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness({ mode: "json" });
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "no fetch" }],
        },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 100,
      chunkModels: [undefined],
    });
    const blocked = await ext.emit(
      "message_end",
      { type: "message_end", message: createAssistantMessage() },
      ctxHandle.ctx,
    );
    expect(blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("input-unverified");
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});
