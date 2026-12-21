import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { createSessionOwner } from "../../session/session.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  bindSession,
} from "../bindSession.ts";
import {
  cleanupBindSessionTest,
  createAssistantMessage,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createStartedBindHarness,
  failedReadiness,
  healthyReadiness,
  installFakeChatFetch,
} from "./bindSessionHarnessHelpers.ts";
import {
  drivePhysicalPrimaryFetch,
  emitStreamChunks,
  expectTerminalBlockResponse,
  postSimpleChat,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession fail-closed hooks and post-shutdown admission gate", () => {
  it("latches and aborts locally without throwing on unexpected before_provider_request failures", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "json" });
    const throwingCtx = {
      ...ctxHandle.ctx,
      get model() {
        throw new Error("corrupt model getter");
      },
    };
    await expect(
      ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "hi" }],
          },
        },
        throwingCtx,
      ),
    ).resolves.toBeUndefined();

    expect(owner.getFailure()?.code).toBe("before-provider-request-error");
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "pre-check ctx.model throw", failOnModelRead: 1 },
    { label: "post-complete ctx.model throw", failOnModelRead: 2 },
  ])(
    "fails closed at message_end on $label by latching, aborting, and returning blocked replacement",
    async ({ failOnModelRead }) => {
      const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
        await createStartedBindHarness({ mode: "json" });
      await drivePhysicalPrimaryFetch({
        ext,
        ctx: ctxHandle.ctx,
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "throw at message_end" }],
        },
      });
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
      let modelReads = 0;
      const throwingCtx = {
        ...ctxHandle.ctx,
        get model() {
          modelReads += 1;
          if (modelReads >= failOnModelRead) {
            throw new Error("Extension runner invalidated");
          }
          return ctxHandle.getModel();
        },
      };
      const toolMsg = createAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      });
      const replaced = await ext.emit(
        "message_end",
        { type: "message_end", message: toolMsg },
        throwingCtx,
      );
      expect(replaced).toMatchObject({
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("message-end-verification-error");
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(handle.session.getSnapshot().isGenerating).toBe(false);
    },
  );

  it.each(["reload", "new", "resume", "fork"] as const)(
    "keeps the admission gate closed after healthy session_shutdown(%s) if no replacement binds",
    async (reason) => {
      const { requests } = installFakeChatFetch();
      const unwrappedFetch = globalThis.fetch;
      const owner = createSessionOwner();
      const reportError = vi.fn();
      const onOneShotFailure = vi.fn();
      const ext = createFakeExtension();
      const ctxHandle = createFakeContext({ mode: "json" });
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return healthyReadiness();
        }),
        createDispatcher: () => {
          return createFakeDispatcher().dispatcher;
        },
        reportError,
        onOneShotFailure,
      });
      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      await ext.emit(
        "session_shutdown",
        { type: "session_shutdown", reason },
        ctxHandle.ctx,
      );

      expect(globalThis.fetch).not.toBe(unwrappedFetch);
      await expectTerminalBlockResponse(
        postSimpleChat("missing replacement"),
        /relaunch Magpie|replacement/i,
      );
      expect(requests).toHaveLength(0);
      expect(owner.getFailure()?.code).toBe("session-replacement-failed");
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the admission gate closed after latched session_shutdown(reload) and preserves the original failure", async () => {
    const { requests } = installFakeChatFetch();
    const owner = createSessionOwner();
    const reportError = vi.fn();
    const ext = createFakeExtension();
    const ctxHandle = createFakeContext({ mode: "rpc" });
    bindSession({
      pi: ext.pi,
      owner,
      check: vi.fn(async () => {
        return failedReadiness({ message: "Original resident failure." });
      }),
      createDispatcher: () => {
        return createFakeDispatcher().dispatcher;
      },
      reportError,
    });

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      ctxHandle.ctx,
    );

    await expectTerminalBlockResponse(
      postSimpleChat("post latch failed reload"),
      "Original resident failure.",
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()?.message).toBe("Original resident failure.");
    expect(reportError).toHaveBeenCalled();
  });

  it("keeps the admission gate closed if replacement throws before transport installation", async () => {
    const { owner, ext, ctxHandle, requests, reportError } =
      await createStartedBindHarness({ mode: "rpc" });
    await ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      ctxHandle.ctx,
    );

    expect(() => {
      bindSession({
        pi: createFakeExtension().pi,
        owner,
        createDispatcher: () => {
          throw new Error("dispatcher init failed");
        },
        reportError,
      });
    }).toThrow("dispatcher init failed");

    await expectTerminalBlockResponse(
      postSimpleChat("after dispatcher fail"),
      /relaunch Magpie|replacement|bind/i,
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});
