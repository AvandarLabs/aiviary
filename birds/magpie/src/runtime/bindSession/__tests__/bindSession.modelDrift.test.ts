import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { LockedModelCandidate } from "../../../model/restoreMagpieModel/restoreMagpieModel.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import { createSessionOwner } from "../../session/session.ts";
import { bindSession } from "../bindSession.ts";
import {
  cleanupBindSessionTest,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createForeignModel,
  createLockedModel,
  healthyReadiness,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession model lock failure and mid-generation drift", () => {
  it.each([
    {
      label: "missing candidate",
      scopedModels: [] as ReadonlyArray<
        Readonly<{ model: LockedModelCandidate }>
      >,
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 0,
    },
    {
      label: "same-ID wrong-endpoint candidate only",
      scopedModels: [
        { model: createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }) },
      ],
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 0,
    },
    {
      label: "setter refusal",
      scopedModels: [{ model: createLockedModel() }],
      setModel: async () => {
        return false;
      },
      expectedSetModelCalls: 1,
    },
    {
      label: "setter rejection",
      scopedModels: [{ model: createLockedModel() }],
      setModel: async () => {
        throw new Error("auth failure");
      },
      expectedSetModelCalls: 1,
    },
    {
      label: "setter lying about success",
      scopedModels: [{ model: createLockedModel() }],
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 1,
    },
  ])(
    "latches failure on $label and never clears latch on later model_select",
    async ({ scopedModels, setModel, expectedSetModelCalls }) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return healthyReadiness();
      });
      const fakeDispatcher = createFakeDispatcher();
      const reportError = vi.fn();
      const ctxHandle = createFakeContext({
        mode: "rpc",
        initialModel: createForeignModel(),
        scopedModels,
      });
      const ext = createFakeExtension(setModel);

      trackHandle(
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

      expect(ext.setModel).toHaveBeenCalledTimes(expectedSetModelCalls);
      expect(check).not.toHaveBeenCalled();
      expect(owner.getFailure()).toBeDefined();
      expect(ctxHandle.notify).toHaveBeenCalled();
      expect(reportError).toHaveBeenCalledTimes(1);

      // Even if a later model_select switches to the valid model, latch stays.
      const validModel = createLockedModel();
      ctxHandle.setActiveModel(validModel);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: validModel,
          previousModel: createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );

      expect(owner.getFailure()).toBeDefined();
      expect(
        await ext.emit(
          "input",
          { type: "input", text: "still blocked", source: "rpc" },
          ctxHandle.ctx,
        ),
      ).toEqual({ action: "handled" });
      expect(
        await ext.emit(
          "tool_call",
          { type: "tool_call", toolCallId: "t1", toolName: "bash", input: {} },
          ctxHandle.ctx,
        ),
      ).toMatchObject({ block: true });
    },
  );

  it("aborts and latches immediately when the model drifts during generation", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return healthyReadiness();
    });
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
    const ctxHandle = createFakeContext({ mode: "rpc" });
    const ext = createFakeExtension();

    trackHandle(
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
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "hi" }],
        },
      },
      ctxHandle.ctx,
    );

    const drifted = createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" });
    ctxHandle.setActiveModel(drifted);
    await ext.emit(
      "model_select",
      {
        type: "model_select",
        model: drifted,
        previousModel: createLockedModel(),
        source: "set",
      },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(
      await ext.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "t2", toolName: "write", input: {} },
        ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
  });

  it("notifies with the mid-generation drift message and latches steering input drift", async () => {
    const owner = createSessionOwner();
    const fakeDispatcher = createFakeDispatcher();
    const ctxHandle = createFakeContext({ mode: "rpc" });
    const ext = createFakeExtension();

    const handle = trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError: vi.fn(),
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
          messages: [{ role: "user", content: "streaming turn" }],
        },
      },
      ctxHandle.ctx,
    );

    // Steering input arriving while generating with drifted model latches.
    ctxHandle.setActiveModel(
      createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }),
    );
    expect(
      await ext.emit(
        "input",
        {
          type: "input",
          text: "steer",
          source: "rpc",
          streamingBehavior: "steer",
        },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
    expect(ext.setModel).not.toHaveBeenCalled();
    expect(owner.getFailure()?.code).toBe("model-drift-during-generation");
    expect(ctxHandle.notify).toHaveBeenCalledWith(
      expect.stringContaining("aborted generation"),
      "error",
    );
    await handle.dispose();
  });
});
