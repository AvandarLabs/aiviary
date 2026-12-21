import { afterEach, describe, expect, it } from "vitest";
import { createAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  MAGPIE_TURN_CORRELATION_HEADER,
  createTurnCorrelator,
  installChatTransport,
} from "../chatTransport.ts";
import type { ChatTransportCleanup } from "../chatTransport.ts";
import {
  buildChatPayload,
  buildJsonPostInit,
  createDeferred,
  healthyReadiness,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectRunAbortedResponse,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type { Deferred } from "./chatTransportFixture.types.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

function _createDeferredCancelResponse(
  options: Readonly<{
    mode: "redirect" | "model-lock-drift";
    sinkUrl: string;
    onCancel: () => Promise<void>;
    onDrift: () => void;
  }>,
): Response {
  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      return options.onCancel();
    },
  });
  if (options.mode === "redirect") {
    return new Response(body, {
      status: 307,
      headers: { location: `${options.sinkUrl}/redir` },
    });
  }
  options.onDrift();
  return new Response(body, { status: 200 });
}

function _installControllableModelTransport(
  options: Readonly<{
    session: ChildSession;
    isModelValid: () => boolean;
  }>,
): ChatTransportCleanup {
  const dispose = installChatTransport({
    session: options.session,
    accounting: createAccounting(),
    dispatcher: createManagedDispatcher(),
    checkModel: options.isModelValid,
  });
  registerCleanup(dispose);
  return dispose;
}

function _createDeferredCancelOverride(
  options: Readonly<{
    mode: "redirect" | "model-lock-drift";
    sinkUrl: string;
    session: ChildSession;
    cancelStarted: Deferred<void>;
    cancelRelease: Deferred<void>;
    onDrift: () => void;
  }>,
) {
  let downstreamCalls = 0;
  let latchDuringCancel: string | undefined;
  return {
    overrideProviderCall: () => {
      downstreamCalls += 1;
      if (downstreamCalls > 1) {
        return new Response("{}", { status: 200 });
      }
      return _createDeferredCancelResponse({
        mode: options.mode,
        sinkUrl: options.sinkUrl,
        onCancel: () => {
          latchDuringCancel = options.session.getFailure()?.code;
          options.cancelStarted.resolve();
          return options.cancelRelease.promise;
        },
        onDrift: options.onDrift,
      });
    },
    getDownstreamCalls: () => {
      return downstreamCalls;
    },
    getLatchDuringCancel: () => {
      return latchDuringCancel;
    },
  };
}

async function _setupDeferredBodyCancel(mode: "redirect" | "model-lock-drift") {
  const harness = await createTestHarness();
  const { session } = await createReadySession();
  const cancelStarted = createDeferred<void>();
  const cancelRelease = createDeferred<void>();
  let isModelValid = true;
  const override = _createDeferredCancelOverride({
    mode,
    sinkUrl: harness.sinkServer.url,
    session,
    cancelStarted,
    cancelRelease,
    onDrift: () => {
      isModelValid = false;
    },
  });
  const { capturingFetch } = createCapturingFetch({
    providerPort: harness.providerServer.port,
    overrideProviderCall: override.overrideProviderCall,
  });
  globalThis.fetch = capturingFetch;
  const dispose = _installControllableModelTransport({
    session,
    isModelValid: () => {
      return isModelValid;
    },
  });
  return {
    session,
    cancelStarted,
    cancelRelease,
    dispose,
    getDownstreamCalls: override.getDownstreamCalls,
    getLatchDuringCancel: override.getLatchDuringCancel,
  };
}

async function _setupPreparedRunSignalTransport(runAbort: AbortController) {
  const harness = await createTestHarness();
  const ready = await createReadySession();
  const correlator = createTurnCorrelator();
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: harness.providerServer.port,
  });
  globalThis.fetch = capturingFetch;
  const dispose = installChatTransport({
    session: ready.session,
    accounting: createAccounting(),
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
    correlateAttempt: correlator.correlate,
    getPreparedRunSignal: (token) => {
      return correlator.matchesPreparedTurn(token)
        ? runAbort.signal
        : undefined;
    },
  });
  registerCleanup(dispose);
  return { ...ready, correlator, providerCalls, dispose };
}

describe("installChatTransport deferred body cancel and prepared-run abort", () => {
  it.each([
    { mode: "redirect" as const, expectedCode: "chat-redirect-denied" },
    {
      mode: "model-lock-drift" as const,
      expectedCode: "chat-model-lock-drift",
    },
  ])(
    "latches $mode failure before deferred response body cleanup settles and blocks concurrent sends",
    async ({ mode, expectedCode }) => {
      const setup = await _setupDeferredBodyCancel(mode);
      try {
        const firstFetch = postDefaultChat();
        await setup.cancelStarted.promise;

        expect(setup.getLatchDuringCancel()).toBe(expectedCode);
        expect(setup.session.getFailure()?.code).toBe(expectedCode);

        const secondFetch = postDefaultChat();
        await expectTerminalBlockResponse(secondFetch);
        expect(setup.getDownstreamCalls()).toBe(1);

        const firstSettled = await Promise.race([
          firstFetch,
          new Promise<"STALLED">((resolve) => {
            setTimeout(() => {
              resolve("STALLED");
            }, 150);
          }),
        ]);
        expect(firstSettled).not.toBe("STALLED");
        if (firstSettled !== "STALLED") {
          await expectTerminalBlockResponse(Promise.resolve(firstSettled));
        }
      } finally {
        setup.cancelRelease.resolve();
        setup.dispose();
      }
    },
  );

  it.each(["tagged-primary", "headerless"] as const)(
    "returns non-retryable 499 without sends or latch when omitted-signal prepared run aborts (%s)",
    async (mode) => {
      const runAbort = new AbortController();
      const setup = await _setupPreparedRunSignalTransport(runAbort);
      const payload = buildChatPayload({
        messages: [{ role: "user", content: `omitted ${mode}` }],
      });
      const headers: Record<string, string> = {};
      if (mode === "tagged-primary") {
        setup.correlator.recordHeaderToken("primary-tok");
        headers[MAGPIE_TURN_CORRELATION_HEADER] = "primary-tok";
      }
      setup.correlator.beginPreparedTurn({
        messages: payload["messages"] as readonly unknown[],
      });
      runAbort.abort(new Error("prepared run aborted"));

      await expectRunAbortedResponse(
        globalThis.fetch(
          CHAT_COMPLETIONS_URL,
          buildJsonPostInit(payload, headers),
        ),
      );
      expect(setup.getChecksBeforeAttempts()).toBe(0);
      expect(setup.providerCalls).toHaveLength(0);
      expect(setup.session.getFailure()).toBeUndefined();
      setup.dispose();
    },
  );

  it("preserves independent lifetime of tagged and headerless auxiliary calls when prepared run aborts", async () => {
    const runAbort = new AbortController();
    const setup = await _setupPreparedRunSignalTransport(runAbort);
    const primaryPayload = buildChatPayload({
      messages: [{ role: "user", content: "prepared primary" }],
    });
    const auxPayload = buildChatPayload({
      messages: [{ role: "user", content: "independent aux" }],
    });
    setup.correlator.recordHeaderToken("primary-tok");
    setup.correlator.beginPreparedTurn({
      messages: primaryPayload["messages"] as readonly unknown[],
    });
    setup.correlator.recordHeaderToken("summary-tok");
    runAbort.abort(new Error("primary aborted"));

    const taggedAux = await globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(auxPayload, {
        [MAGPIE_TURN_CORRELATION_HEADER]: "summary-tok",
      }),
    );
    expect(taggedAux.status).toBe(200);
    await taggedAux.text();

    const headerlessAux = await globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(auxPayload),
    );
    expect(headerlessAux.status).toBe(200);
    await headerlessAux.text();

    expect(setup.providerCalls).toHaveLength(2);
    expect(setup.session.getFailure()).toBeUndefined();
    expect(setup.correlator.hasConfirmedPrimaryResponse()).toBe(false);
    setup.dispose();
  });

  it("returns non-retryable 499 when omitted-signal prepared run aborts during beforeAttempt", async () => {
    const runAbort = new AbortController();
    const setup = await _setupPreparedRunSignalTransport(runAbort);
    const readinessGate = createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return readinessGate.promise;
    });
    const payload = buildChatPayload({
      messages: [{ role: "user", content: "abort during beforeAttempt" }],
    });
    setup.correlator.recordHeaderToken("primary-tok");
    setup.correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    expect(setup.session.reserveAttempt()).toBe(true);

    const pending = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(payload, {
        [MAGPIE_TURN_CORRELATION_HEADER]: "primary-tok",
      }),
    );
    await Promise.resolve();
    runAbort.abort(new Error("canceled while awaiting readiness"));

    await expectRunAbortedResponse(pending);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeUndefined();
    readinessGate.resolve(healthyReadiness());
    setup.dispose();
  });

  it("ignores asynchronous rejection from deferred response body cancel after latching", async () => {
    const setup = await _setupDeferredBodyCancel("redirect");
    try {
      const firstFetch = postDefaultChat();
      await setup.cancelStarted.promise;
      await expectTerminalBlockResponse(firstFetch, /redirect/i);
      setup.cancelRelease.reject(new Error("stream cancel rejected"));
      await Promise.resolve();
      expect(setup.session.getFailure()?.code).toBe("chat-redirect-denied");
      expect(setup.getDownstreamCalls()).toBe(1);
    } finally {
      setup.dispose();
    }
  });
});
