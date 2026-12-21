import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_COMPLETIONS_URL } from "../../chatTransport/chatTransport.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import {
  SESSION_IDLE_HEARTBEAT_MS,
  createSessionOwner,
} from "../../session/session.ts";
import type {
  SessionCheckRequest,
  SessionOwner,
} from "../../session/session.ts";
import { bindSession } from "../bindSession.ts";
import {
  cleanupBindSessionTest,
  createDeferred,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  failedReadiness,
  healthyReadiness,
  installFakeChatFetch,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import {
  expectTerminalBlockResponse,
  postSimpleChat,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _bindAndStartForOwner(
  options: Readonly<{
    owner: SessionOwner;
    reason: "startup" | "reload";
    check: (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>;
  }>,
) {
  const ext = createFakeExtension();
  const ctxHandle = createFakeContext({ mode: "rpc" });
  const handle = trackHandle(
    bindSession({
      pi: ext.pi,
      owner: options.owner,
      check: options.check,
      createDispatcher: () => {
        return createFakeDispatcher().dispatcher;
      },
      reportError: vi.fn(),
    }),
  );
  await ext.emit(
    "session_start",
    { type: "session_start", reason: options.reason },
    ctxHandle.ctx,
  );
  return { ext, ctxHandle, handle };
}

async function _runLatchedReloadCycle(owner: SessionOwner) {
  const first = await _bindAndStartForOwner({
    owner,
    reason: "startup",
    check: vi.fn(async () => {
      return failedReadiness();
    }),
  });
  await first.ext.emit(
    "session_shutdown",
    { type: "session_shutdown", reason: "reload" },
    first.ctxHandle.ctx,
  );
  const secondCheck = vi.fn(async () => {
    return healthyReadiness();
  });
  const second = await _bindAndStartForOwner({
    owner,
    reason: "reload",
    check: secondCheck,
  });
  return {
    secondCheck,
    secondExt: second.ext,
    secondCtx: second.ctxHandle,
    secondHandle: second.handle,
  };
}

describe("bindSession lifecycle cleanup, replacement, and latched reload", () => {
  it("keeps a healthy session running on a cancelled foreign switch and cleans up on shutdown or interrupted replacement", async () => {
    vi.useFakeTimers();
    const { requests } = installFakeChatFetch();
    const owner: SessionOwner = createSessionOwner();
    const firstCheckDeferred = createDeferred<ReadinessResult>();
    let firstIdleSignal: AbortSignal | undefined;
    const firstCheck = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      if (request.phase === "idle") {
        firstIdleSignal = request.signal;
        return await firstCheckDeferred.promise;
      }
      return healthyReadiness();
    });
    const firstDispatcher = createFakeDispatcher();
    const firstExt = createFakeExtension();
    const firstCtx = createFakeContext({ mode: "rpc" });

    trackHandle(
      bindSession({
        pi: firstExt.pi,
        owner,
        check: firstCheck,
        createDispatcher: () => {
          return firstDispatcher.dispatcher;
        },
        assertSession: async () => {
          throw new Error("outside session directory");
        },
        reportError: vi.fn(),
      }),
    );

    await firstExt.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      firstCtx.ctx,
    );

    // Cancelled foreign switch must NOT dispose or clear status.
    expect(
      await firstExt.emit(
        "session_before_switch",
        {
          type: "session_before_switch",
          reason: "resume",
          targetSessionFile: "/tmp/foreign/other.jsonl",
        },
        firstCtx.ctx,
      ),
    ).toEqual({ cancel: true });
    expect(firstDispatcher.close).not.toHaveBeenCalled();
    expect(firstCtx.setStatus).not.toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      undefined,
    );

    // Advance 2m so the single idle heartbeat fires and stays in-flight.
    vi.advanceTimersByTime(SESSION_IDLE_HEARTBEAT_MS);
    expect(firstIdleSignal).toBeDefined();
    expect(firstIdleSignal?.aborted).toBe(false);

    // Interrupted shutdown: replacement claims owner without prior shutdown.
    const secondCheck = vi.fn(async () => {
      return healthyReadiness();
    });
    const secondDispatcher = createFakeDispatcher();
    const secondExt = createFakeExtension();
    const secondCtx = createFakeContext({ mode: "rpc" });

    const secondHandle = trackHandle(
      bindSession({
        pi: secondExt.pi,
        owner,
        check: secondCheck,
        createDispatcher: () => {
          return secondDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    expect(firstIdleSignal?.aborted).toBe(true);
    expect(firstDispatcher.close).toHaveBeenCalledTimes(1);
    expect(firstExt.handlers.size).toBe(0);

    // Late resolution from the replaced session cannot update status/latch.
    const statusCallsBeforeLate = firstCtx.setStatus.mock.calls.length;
    firstCheckDeferred.resolve(failedReadiness());
    await Promise.resolve();
    await Promise.resolve();
    expect(firstCtx.setStatus.mock.calls.length).toBe(statusCallsBeforeLate);
    expect(owner.getFailure()).toBeUndefined();

    // Replacement session starts with one timer and cleans up on shutdown.
    await secondExt.emit(
      "session_start",
      { type: "session_start", reason: "reload" },
      secondCtx.ctx,
    );
    expect(vi.getTimerCount()).toBe(1);

    await secondExt.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      secondCtx.ctx,
    );
    expect(secondDispatcher.close).toHaveBeenCalledTimes(1);
    expect(secondCtx.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      undefined,
    );
    expect(secondExt.handlers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Restored globalThis.fetch works after shutdown.
    await globalThis.fetch(CHAT_COMPLETIONS_URL, { method: "GET" });
    expect(requests).toHaveLength(1);
    await secondHandle.dispose();
  });

  it("blocks provider chat traffic across a fresh replacement instance after a latched failure", async () => {
    const { requests } = installFakeChatFetch();
    const { secondCheck, secondExt, secondCtx, secondHandle } =
      await _runLatchedReloadCycle(createSessionOwner());

    expect(secondCheck).not.toHaveBeenCalled();
    expect(secondCtx.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    expect(
      await secondExt.emit(
        "input",
        { type: "input", text: "after reload", source: "rpc" },
        secondCtx.ctx,
      ),
    ).toEqual({ action: "handled" });
    await expectTerminalBlockResponse(postSimpleChat("after reload"));
    expect(
      requests.filter(({ url }) => {
        return url === "/v1/chat/completions";
      }),
    ).toHaveLength(0);

    await secondHandle.dispose();
  });

  it.each(["quit", "reload", "resume", "new", "fork"] as const)(
    "cleans up only its own resources on session_shutdown(%s) without clearing process failure",
    async (reason) => {
      vi.useFakeTimers();
      const owner = createSessionOwner();
      const firstDispatcher = createFakeDispatcher();
      const firstExt = createFakeExtension();
      const firstCtx = createFakeContext({ mode: "rpc" });

      trackHandle(
        bindSession({
          pi: firstExt.pi,
          owner,
          check: vi.fn(async () => {
            return failedReadiness();
          }),
          createDispatcher: () => {
            return firstDispatcher.dispatcher;
          },
          reportError: vi.fn(),
        }),
      );

      await firstExt.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        firstCtx.ctx,
      );
      expect(owner.getFailure()).toBeDefined();

      await firstExt.emit(
        "session_shutdown",
        { type: "session_shutdown", reason },
        firstCtx.ctx,
      );
      expect(firstDispatcher.close).toHaveBeenCalledTimes(1);
      expect(firstCtx.setStatus).toHaveBeenLastCalledWith(
        MAGPIE_RUNTIME_STATUS_KEY,
        undefined,
      );
      expect(firstExt.handlers.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(owner.getFailure()).toBeDefined();
    },
  );
});
