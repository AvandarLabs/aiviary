import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { LockedModelCandidate } from "../../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import { createSessionOwner } from "../../session/session.ts";
import type { SessionCheckRequest } from "../../session/session.ts";
import {
  MAGPIE_RUNTIME_OWNER_SYMBOL,
  bindSession,
  getProcessSessionOwner,
} from "../bindSession.ts";
import type {
  Deferred,
  FakeContextHandle,
  FakeExtensionHarness,
} from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createDeferred,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createForeignModel,
  createLockedModel,
  healthyReadiness,
  installFakeChatFetch,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import {
  expectTerminalBlockResponse,
  postSimpleChat,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _assertPreStartGating(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctxHandle: Readonly<FakeContextHandle>;
    requests: readonly unknown[];
  }>,
): Promise<void> {
  const { ext, ctxHandle, requests } = options;
  expect(
    await ext.emit(
      "input",
      { type: "input", text: "early", source: "rpc" },
      ctxHandle.ctx,
    ),
  ).toEqual({ action: "handled" });
  expect(
    await ext.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "t1", toolName: "read", input: {} },
      ctxHandle.ctx,
    ),
  ).toMatchObject({ block: true });
  expect(ctxHandle.abort).toHaveBeenCalledTimes(1);
  await ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    ctxHandle.ctx,
  );
  expect(ctxHandle.abort).toHaveBeenCalledTimes(2);
  await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
  expect(ctxHandle.abort).toHaveBeenCalledTimes(3);
  await expectTerminalBlockResponse(postSimpleChat("early"));
  expect(requests).toHaveLength(0);
}

async function _assertStartTransitionsAndReady(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctxHandle: Readonly<FakeContextHandle>;
    check: ReturnType<typeof vi.fn>;
    reportError: ReturnType<typeof vi.fn>;
    startDeferred: Readonly<Deferred<ReadinessResult>>;
  }>,
): Promise<void> {
  const { ext, ctxHandle, startDeferred } = options;
  const startPromise = ext.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    ctxHandle.ctx,
  );
  expect(ctxHandle.setStatus).toHaveBeenCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    expect.stringContaining("blocked"),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(ctxHandle.setStatus).toHaveBeenCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    expect.stringContaining("waiting"),
  );
  expect(
    await ext.emit(
      "input",
      { type: "input", text: "still starting", source: "rpc" },
      ctxHandle.ctx,
    ),
  ).toEqual({ action: "handled" });
  startDeferred.resolve(healthyReadiness());
  await startPromise;
  expect(options.check).toHaveBeenCalledWith(
    expect.objectContaining({ phase: "start" }),
  );
  expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · ?/131072 · 22.0 GiB`,
  );
  expect(options.reportError).not.toHaveBeenCalled();
}

describe("getProcessSessionOwner", () => {
  it("shares one process-wide SessionOwner via Symbol.for(avandar.magpie.runtime.v1)", () => {
    const firstOwner = getProcessSessionOwner();
    const secondOwner = getProcessSessionOwner();
    expect(firstOwner).toBe(secondOwner);
    expect(
      (globalThis as Record<PropertyKey, unknown>)[MAGPIE_RUNTIME_OWNER_SYMBOL],
    ).toBe(firstOwner);
  });
});

describe("bindSession startup gating and model lock restoration", () => {
  it("gates input, agent, tools, and chat until session_start restores and verifies the resident", async () => {
    const { requests } = installFakeChatFetch();
    const startDeferred = createDeferred<ReadinessResult>();
    const check = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      return request.phase === "start"
        ? await startDeferred.promise
        : healthyReadiness();
    });
    const reportError = vi.fn();
    const ext = createFakeExtension();
    const ctxHandle = createFakeContext({ mode: "rpc" });
    trackHandle(
      bindSession({
        pi: ext.pi,
        owner: createSessionOwner(),
        check,
        createDispatcher: () => {
          return createFakeDispatcher().dispatcher;
        },
        reportError,
      }),
    );

    await _assertPreStartGating({ ext, ctxHandle, requests });
    await _assertStartTransitionsAndReady({
      ext,
      ctxHandle,
      check,
      reportError,
      startDeferred,
    });
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "hello", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
  });

  it("holds a reentrancy guard through recursive model_select and calls setModel once", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return healthyReadiness();
    });
    const fakeDispatcher = createFakeDispatcher();
    const ctxHandle = createFakeContext({
      mode: "rpc",
      initialModel: createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }),
      scopedModels: [{ model: createLockedModel() }],
    });
    const ext = createFakeExtension(async (model) => {
      const candidate = model as LockedModelCandidate;
      ctxHandle.setActiveModel(candidate);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: candidate,
          previousModel: createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );
      return true;
    });

    trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "resume" },
      ctxHandle.ctx,
    );

    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(owner.getFailure()).toBeUndefined();
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "ok", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
  });

  it("latches when nested model_select drifts ctx.model away before setModel returns", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return healthyReadiness();
    });
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
    const driftedModel = createLockedModel({
      baseUrl: "http://127.0.0.1:9999/v1",
    });
    const ctxHandle = createFakeContext({
      mode: "rpc",
      initialModel: createForeignModel(),
      scopedModels: [{ model: createLockedModel() }],
    });
    const ext = createFakeExtension(async () => {
      ctxHandle.setActiveModel(driftedModel);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: driftedModel,
          previousModel: createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );
      return true;
    });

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

    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(check).not.toHaveBeenCalled();
    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.notify).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "blocked", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
  });
});
