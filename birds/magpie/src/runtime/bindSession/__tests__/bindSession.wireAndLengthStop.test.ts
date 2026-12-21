import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession.ts";
import {
  cleanupBindSessionTest,
  createDeferred,
  createStartedBindHarness,
  healthyReadiness,
} from "./bindSessionHarnessHelpers.ts";
import { emitVerifiedTurn } from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession wire model identity, renewal abort, and length stops", () => {
  it("accepts :latest wire model alias in stream chunks and responseModel", async () => {
    const { owner, ext, ctxHandle, check } = await createStartedBindHarness();
    const replaced = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      chunkModels: [`${MAGPIE_MODEL.id}:latest`, `${MAGPIE_MODEL.id}:latest`],
      messageOverrides: { responseModel: `${MAGPIE_MODEL.id}:latest` },
    });

    expect(replaced).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "complete" }),
    );
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 100/131072 · 22.0 GiB`,
    );
  });

  it.each([
    {
      label: "contradictory chunk.model after valid :latest chunk",
      chunkModels: [`${MAGPIE_MODEL.id}:latest`, "rogue-model-99"],
      responseModel: `${MAGPIE_MODEL.id}:latest`,
    },
    {
      label: "wrong tag in chunk.model",
      chunkModels: [`${MAGPIE_MODEL.id}:dev`],
      responseModel: `${MAGPIE_MODEL.id}:dev`,
    },
    {
      label: "contradictory message.responseModel without chunk.model",
      chunkModels: [undefined],
      responseModel: "rogue-response-model-77",
    },
  ])(
    "blocks $label even with healthy counts and inventory",
    async ({ chunkModels, responseModel }) => {
      const { owner, ext, ctxHandle, check, reportError } =
        await createStartedBindHarness({ mode: "json" });
      const replaced = await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        chunkModels,
        messageOverrides: {
          responseModel,
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "c1", name: "write", arguments: {} },
          ],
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
      expect(owner.getFailure()?.code).toBe("wire-model-mismatch");
      expect(
        check.mock.calls.map(([request]) => {
          return request.phase;
        }),
      ).toEqual(["start", "request"]);
      const diagnostic = reportError.mock.calls[0]?.[0] as { message: string };
      expect(diagnostic.message).not.toContain("rogue-");
    },
  );

  it("aborts delayed post-chat renewal via ctx.signal without latching and allows a healthy follow-up prompt", async () => {
    const renewGate = createDeferred<ReadinessResult>();
    const completeEntered = createDeferred<void>();
    let completeSignal: AbortSignal | undefined;
    let completeCalls = 0;
    const { owner, ext, ctxHandle, handle, reportError } =
      await createStartedBindHarness({
        mode: "rpc",
        check: async (request) => {
          if (request.phase === "complete") {
            completeCalls += 1;
            if (completeCalls === 1) {
              completeSignal = request.signal;
              completeEntered.resolve();
              return await renewGate.promise;
            }
          }
          return healthyReadiness();
        },
      });

    const runAbort = new AbortController();
    ctxHandle.setSignal(runAbort.signal);
    const turnPromise = emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 250,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
      },
    });
    await completeEntered.promise;
    expect(completeSignal?.aborted).toBe(false);

    runAbort.abort(new Error("user cancelled during renewal"));
    const abortedResult = await turnPromise;
    expect(completeSignal?.aborted).toBe(true);
    expect(abortedResult).toMatchObject({
      message: { role: "assistant", content: [], stopReason: "aborted" },
    });
    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(handle.session.getSnapshot().lastVerifiedInput).toBeUndefined();

    renewGate.reject(new Error("aborted renewal"));
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );

    // Follow-up healthy prompt completes cleanly and updates verified input.
    ctxHandle.setSignal(new AbortController().signal);
    const healthyResult = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 120,
    });
    expect(healthyResult).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(120);
  });

  it.each(["json", "print"] as const)(
    "reports incomplete output on stderr and sets nonzero exit on terminal length stop in %s mode",
    async (mode) => {
      const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
        await createStartedBindHarness({ mode });

      const accepted = await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      });
      expect(accepted).toBeUndefined();
      expect(owner.getFailure()).toBeUndefined();
      expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
      expect(onOneShotFailure).not.toHaveBeenCalled();

      await ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        ctxHandle.ctx,
      );
      expect(owner.getFailure()).toBeUndefined();
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "magpie",
          message: expect.stringMatching(/output token limit|incomplete/i),
        }),
      );
    },
  );

  it("preserves recovery when a later turn completes cleanly after an earlier length stop", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "json" });

    expect(
      await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      }),
    ).toBeUndefined();
    expect(
      await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 110,
        messageOverrides: { stopReason: "stop" },
      }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(onOneShotFailure).not.toHaveBeenCalled();
  });

  it("keeps rpc sessions unlatched without one-shot exit on terminal length stop", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await createStartedBindHarness({ mode: "rpc" });

    expect(
      await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(onOneShotFailure).not.toHaveBeenCalled();
  });
});
