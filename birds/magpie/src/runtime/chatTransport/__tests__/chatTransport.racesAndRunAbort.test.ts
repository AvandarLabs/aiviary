import { afterEach, describe, expect, it } from "vitest";
import { createAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  createTurnCorrelator,
  installChatTransport,
  installDetachedAdmissionGate,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  buildJsonPostInit,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  installSimpleTransport,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

function _queueMicrotaskCallback(
  options: Readonly<{ offset: number; callback: () => void }>,
): void {
  const step = (remaining: number): void => {
    if (remaining <= 0) {
      options.callback();
      return;
    }
    void Promise.resolve().then(() => {
      step(remaining - 1);
    });
  };
  step(options.offset);
}

function _wrapSessionOwnership(
  options: Readonly<{
    session: ChildSession;
    isOwnerCurrent: (() => boolean) | undefined;
  }>,
): ChildSession {
  if (options.isOwnerCurrent === undefined) {
    return options.session;
  }
  const checkCurrent = options.isOwnerCurrent;
  return {
    ...options.session,
    isCurrent: () => {
      return checkCurrent() && options.session.isCurrent();
    },
  };
}

async function _setupSpiedHeaderlessCorrelator(
  options: Readonly<{
    messageContent: string;
    isOwnerCurrent?: () => boolean;
  }>,
) {
  const harness = await createTestHarness();
  const { session } = await createReadySession();
  const correlator = createTurnCorrelator();
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: harness.providerServer.port,
  });
  globalThis.fetch = capturingFetch;
  let correlateCalls = 0;
  const dispose = installChatTransport({
    session: _wrapSessionOwnership({
      session,
      isOwnerCurrent: options.isOwnerCurrent,
    }),
    accounting: createAccounting(),
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
    correlateAttempt: (input) => {
      correlateCalls += 1;
      return correlator.correlate(input);
    },
  });
  registerCleanup(dispose);
  const messages = [{ role: "user", content: options.messageContent }];
  correlator.beginPreparedTurn({ messages });
  return {
    session,
    payload: buildChatPayload({ messages }),
    providerCalls,
    dispose,
    getCorrelateCalls: () => {
      return correlateCalls;
    },
  };
}

describe("installChatTransport pre-correlation races and superseded guards", () => {
  it.each([1, 2, 3] as const)(
    "rechecks caller cancellation after outer validation await before correlating at microtask offset %i",
    async (offset) => {
      const setup = await _setupSpiedHeaderlessCorrelator({
        messageContent: "headerless cancel race",
      });
      const callerAbort = new AbortController();
      const fetchPromise = globalThis.fetch(CHAT_COMPLETIONS_URL, {
        ...buildJsonPostInit(setup.payload),
        signal: callerAbort.signal,
      });
      _queueMicrotaskCallback({
        offset,
        callback: () => {
          callerAbort.abort(new Error("aborted before correlation"));
        },
      });
      await expect(fetchPromise).rejects.toThrow(/aborted before correlation/);
      expect(setup.getCorrelateCalls()).toBe(0);
      expect(setup.session.getFailure()).toBeUndefined();
      expect(setup.providerCalls).toHaveLength(0);
      setup.dispose();
    },
  );

  it("rechecks transport ownership after outer validation await before correlating", async () => {
    let isOwnerCurrent = true;
    const setup = await _setupSpiedHeaderlessCorrelator({
      messageContent: "ownership lost before correlate",
      isOwnerCurrent: () => {
        return isOwnerCurrent;
      },
    });
    const fetchPromise = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(setup.payload),
    );
    _queueMicrotaskCallback({
      offset: 2,
      callback: () => {
        isOwnerCurrent = false;
      },
    });
    await expect(fetchPromise).rejects.toThrow(/active/i);
    expect(setup.getCorrelateCalls()).toBe(0);
    expect(setup.session.getFailure()).toBeUndefined();
    expect(setup.providerCalls).toHaveLength(0);
    setup.dispose();
  });

  it("rechecks existing latch after outer validation await before correlating", async () => {
    const setup = await _setupSpiedHeaderlessCorrelator({
      messageContent: "latched before correlate",
    });
    const fetchPromise = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(setup.payload),
    );
    _queueMicrotaskCallback({
      offset: 2,
      callback: () => {
        setup.session.fail({
          available: false,
          code: "prior-runtime-fault",
          message: "Prior runtime failure latched during validation.",
          fix: "Relaunch Magpie.",
        });
      },
    });
    await expectTerminalBlockResponse(
      fetchPromise,
      "Prior runtime failure latched during validation.",
    );
    expect(setup.getCorrelateCalls()).toBe(0);
    expect(setup.session.getFailure()?.code).toBe("prior-runtime-fault");
    expect(setup.providerCalls).toHaveLength(0);
    setup.dispose();
  });

  it("returns non-retryable 403 from a captured superseded guard when latched without touching the replacement owner", async () => {
    const harness = await createTestHarness();
    const { session: oldSession } = await createReadySession();
    const { session: newSession } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const disposeOld = installSimpleTransport(oldSession);
    const capturedOldGuard = globalThis.fetch;

    oldSession.fail({
      available: false,
      code: "chat-correlation-ambiguous",
      message: "Latched ambiguity before reload.",
      fix: "Relaunch Magpie.",
    });
    disposeOld({ keepGate: true });
    const disposeNew = installSimpleTransport(newSession);

    await expectTerminalBlockResponse(
      postDefaultChat(capturedOldGuard),
      "Latched ambiguity before reload.",
    );
    expect(providerCalls).toHaveLength(0);
    expect(newSession.getFailure()).toBeUndefined();
    expect(newSession.isCurrent()).toBe(true);
    disposeNew();
  });

  it("returns non-retryable 403 from a superseded detached gate when latched without calling onBlocked", async () => {
    const harness = await createTestHarness();
    const { session: newSession } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    let onBlockedCalls = 0;
    const disposeGate = installDetachedAdmissionGate({
      onBlocked: () => {
        onBlockedCalls += 1;
        return new Error("should not run after supersede");
      },
      getFailure: () => {
        return {
          available: false,
          code: "chat-correlation-ambiguous",
          message: "Latched before detached gate superseded.",
          fix: "Relaunch Magpie.",
        };
      },
    });
    registerCleanup(disposeGate);
    const capturedGate = globalThis.fetch;
    const disposeNew = installSimpleTransport(newSession);

    await expectTerminalBlockResponse(
      postDefaultChat(capturedGate),
      "Latched before detached gate superseded.",
    );
    expect(onBlockedCalls).toBe(0);
    expect(providerCalls).toHaveLength(0);
    expect(newSession.getFailure()).toBeUndefined();
    disposeNew();
  });

  it("still rejects an unlatched captured superseded guard as inactive", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createAccounting(),
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);
    const capturedGuard = globalThis.fetch;
    dispose();

    await expect(postDefaultChat(capturedGuard)).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);
  });
});
