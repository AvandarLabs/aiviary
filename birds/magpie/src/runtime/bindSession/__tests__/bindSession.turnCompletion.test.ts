import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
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
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import { emitVerifiedTurn } from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession turn completion, one-shot failures, and invalid payloads", () => {
  it("ignores non-assistant message_end and completes verified assistant turns", async () => {
    const phases: string[] = [];
    const { ext, ctxHandle } = await createStartedBindHarness({
      mode: "json",
      check: async (request) => {
        phases.push(request.phase);
        return healthyReadiness();
      },
    });

    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: { role: "user", content: "hi", timestamp: 1 },
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(phases).toEqual(["start"]);

    expect(
      await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        content: "turn 1",
        chunkModels: [undefined, undefined],
      }),
    ).toBeUndefined();
    expect(phases).toEqual(["start", "request", "complete"]);
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 100/131072 · 22.0 GiB`,
    );
  });

  it("releases ordinary error message_end without latching", async () => {
    const { owner, ext, ctxHandle } = await createStartedBindHarness({
      mode: "json",
    });
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "turn 2" }],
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
            stopReason: "error",
            content: [],
            errorMessage: "temporary socket reset",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
  });

  it("replaces verified tool-calling assistant turns when post-chat check fails", async () => {
    const { ext, ctxHandle, reportError, onOneShotFailure } =
      await createStartedBindHarness({
        mode: "json",
        check: async (request) => {
          return request.phase === "complete"
            ? failedReadiness({ message: "Resident evicted after response." })
            : healthyReadiness();
        },
      });
    const replaced = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      content: "turn 3",
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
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
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith({
      command: "magpie",
      message: "Resident evicted after response.",
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(ctxHandle.shutdown).not.toHaveBeenCalled();
  });

  it.each(["json", "print", "rpc", "tui"] as const)(
    "invokes onOneShotFailure for json/print only and never shuts down %s sessions",
    async (mode) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return failedReadiness();
      });
      const fakeDispatcher = createFakeDispatcher();
      const onOneShotFailure = vi.fn();
      const reportError = vi.fn();
      const ctxHandle = createFakeContext({ mode });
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

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(ctxHandle.shutdown).not.toHaveBeenCalled();
      if (mode === "json" || mode === "print") {
        expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      } else {
        expect(onOneShotFailure).not.toHaveBeenCalled();
      }
      await handle.dispose();
    },
  );

  it("latches invalid provider payloads and releases dangling reservations on agent_settled", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return healthyReadiness();
    });
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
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
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Reserve a valid turn then settle without message_end: releases cleanly.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "aborted early" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(handle.session.getSnapshot().isGenerating).toBe(true);
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(owner.getFailure()).toBeUndefined();

    // Invalid payload latches, aborts, and reports sanitized error.
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: { bad: true } },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    await handle.dispose();
  });
});
