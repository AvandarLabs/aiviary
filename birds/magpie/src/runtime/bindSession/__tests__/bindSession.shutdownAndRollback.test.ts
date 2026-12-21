import { Output } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../../../extensions/magpieModelLock.ts";
import { createSessionOwner } from "../../session/session.ts";
import { bindSession } from "../bindSession.ts";
import type { FakeEventHandler } from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createFakeContext,
  createFakeDispatcher,
  createFakeExtension,
  createForeignModel,
  healthyReadiness,
  installFakeChatFetch,
  trackHandle,
} from "./bindSessionHarnessHelpers.ts";
import {
  expectTerminalBlockResponse,
  postSimpleChat,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

function _createFailingRegistrationPi(unsubscribed: string[]): ExtensionAPI {
  let count = 0;
  // Narrow stub: registration rollback test only exercises on() and setModel().
  return {
    on: (event: string) => {
      count += 1;
      if (count === 3) {
        throw new Error("registration failure");
      }
      return () => {
        unsubscribed.push(event);
      };
    },
    setModel: vi.fn(async () => {
      return true;
    }),
  } as unknown as ExtensionAPI;
}

describe("bindSession shutdown isolation, notify throws, and setup rollback", () => {
  it("stays fail-closed when ctx.ui.notify throws on switch, lock failure, and agent start", async () => {
    const owner = createSessionOwner();
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
    const ctxHandle = createFakeContext({
      mode: "rpc",
      initialModel: createForeignModel(),
      scopedModels: [],
    });
    ctxHandle.notify.mockImplementation(() => {
      throw new Error("Extension runner invalidated");
    });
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
        assertSession: async () => {
          throw new Error("outside session directory");
        },
        reportError,
      }),
    );

    // Unconfined switch and failed assertion must still return cancel: true.
    expect(
      await ext.emit(
        "session_before_switch",
        { type: "session_before_switch", reason: "resume" },
        ctxHandle.ctx,
      ),
    ).toEqual({ cancel: true });
    expect(
      await ext.emit(
        "session_before_switch",
        {
          type: "session_before_switch",
          reason: "resume",
          targetSessionFile: "/tmp/foreign.jsonl",
        },
        ctxHandle.ctx,
      ),
    ).toEqual({ cancel: true });

    // Lock restoration failure must still latch and abort when notify throws.
    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(ctxHandle.abort).toHaveBeenCalled();

    // Agent run must still abort even when notify throws.
    const abortsBeforeRun = ctxHandle.abort.mock.calls.length;
    await ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      ctxHandle.ctx,
    );
    expect(ctxHandle.abort.mock.calls.length).toBeGreaterThan(abortsBeforeRun);
    await handle.dispose();
  });

  it("isolates synchronous throws from unsubscribe and dispatcher.close during shutdown", async () => {
    installFakeChatFetch();
    const unwrappedFetch = globalThis.fetch;
    const owner = createSessionOwner();
    const closeSpy = vi.fn(() => {
      throw new Error("sync close failure");
    });
    const unsubscribeCalls: string[] = [];
    const handlers = new Map<string, FakeEventHandler>();
    let registrationIndex = 0;
    // Narrow stub: shutdown isolation test only calls on() and setModel().
    const pi = {
      on: (event: string, handler: FakeEventHandler) => {
        handlers.set(event, handler);
        const currentIndex = registrationIndex;
        registrationIndex += 1;
        return () => {
          unsubscribeCalls.push(event);
          if (currentIndex === 0) {
            throw new Error("first unsubscribe threw");
          }
          handlers.delete(event);
        };
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;

    const ctxHandle = createFakeContext({ mode: "rpc" });
    bindSession({
      pi,
      owner,
      check: vi.fn(async () => {
        return healthyReadiness();
      }),
      createDispatcher: () => {
        // Narrow stub: shutdown isolation test only invokes dispatcher.close().
        return { close: closeSpy } as unknown as Dispatcher;
      },
      reportError: vi.fn(),
    });

    await handlers.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await expect(
      handlers.get("session_shutdown")?.(
        { type: "session_shutdown", reason: "quit" },
        ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();

    expect(unsubscribeCalls.length).toBeGreaterThan(2);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toBe(unwrappedFetch);
    expect(owner.getCurrent()).toBeUndefined();
  });

  it("rolls back ownership, handlers, and dispatcher while keeping the admission gate closed if bindSession setup throws", async () => {
    const { requests } = installFakeChatFetch();
    const unwrappedFetch = globalThis.fetch;
    const owner = createSessionOwner();
    const fakeDispatcher = createFakeDispatcher();
    const reportError = vi.fn();
    const unsubscribed: string[] = [];
    const failingPi = _createFailingRegistrationPi(unsubscribed);

    expect(() => {
      bindSession({
        pi: failingPi,
        owner,
        check: vi.fn(async () => {
          return healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      });
    }).toThrow("registration failure");

    await Promise.resolve();
    expect(owner.getCurrent()).toBeUndefined();
    expect(unsubscribed).toHaveLength(2);
    expect(fakeDispatcher.close).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toBe(unwrappedFetch);
    await expectTerminalBlockResponse(
      postSimpleChat("after failed bind"),
      /relaunch Magpie|replacement|bind/i,
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("emits the partial-bind failure diagnostic exactly once through magpieModelLock followed by a denied fetch", async () => {
    const { requests } = installFakeChatFetch();
    const errorSpy = vi.spyOn(Output, "error").mockImplementation(() => {});
    let count = 0;
    // Narrow stub: partial-bind test only exercises on() and setModel().
    const failingPi = {
      on: () => {
        count += 1;
        if (count === 3) {
          throw new Error("entry registration failed");
        }
        return () => {};
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;
    try {
      expect(() => {
        magpieModelLock(failingPi);
      }).toThrow("entry registration failed");
      await expectTerminalBlockResponse(
        postSimpleChat("denied after entry failure"),
        /replacement|relaunch Magpie/i,
      );
      expect(requests).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
