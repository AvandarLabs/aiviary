import { afterEach, describe, expect, it } from "vitest";
import { createAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import {
  CHAT_COMPLETIONS_URL,
  MAGPIE_TURN_CORRELATION_HEADER,
  createTurnCorrelator,
  hashChatPayload,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  buildJsonPostInit,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
} from "./chatTransportFetchHelpers.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

function _seedPendingCapacityBoundary(
  options: Readonly<{
    correlator: ReturnType<typeof createTurnCorrelator>;
    peakPendingHeaders: number;
    includeSummary: boolean;
  }>,
): { auxCount: number } {
  const auxCount = options.includeSummary
    ? options.peakPendingHeaders - 2
    : options.peakPendingHeaders - 1;
  options.correlator.recordHeaderToken("primary-tok");
  Array.from({ length: auxCount }, (_entry, index) => {
    return `aux-tok-${index + 1}`;
  }).forEach((token) => {
    options.correlator.recordHeaderToken(token);
  });
  if (options.includeSummary) {
    options.correlator.recordHeaderToken("summary-tok");
  }
  Array.from({ length: auxCount }, (_entry, index) => {
    return `aux-tok-${index + 1}`;
  }).forEach((token) => {
    const result = options.correlator.correlate({
      correlationToken: token,
      payloadHash: hashChatPayload({
        messages: [{ role: "user", content: `aux payload ${token}` }],
      }),
    });
    expect(result).toEqual({ kind: "auxiliary" });
  });
  return { auxCount };
}

function _expectPrimaryBindsAfterReset(
  options: Readonly<{
    correlator: ReturnType<typeof createTurnCorrelator>;
    token: string;
    messages: ReadonlyArray<Readonly<{ role: string; content: string }>>;
  }>,
): void {
  options.correlator.recordHeaderToken(options.token);
  options.correlator.beginPreparedTurn({ messages: options.messages });
  const result = options.correlator.correlate({
    correlationToken: options.token,
    payloadHash: hashChatPayload({ messages: options.messages }),
  });
  expect(result.kind).toBe("primary");
  if (result.kind === "primary") {
    result.onAttemptSettled(true);
  }
  expect(options.correlator.hasConfirmedPrimaryResponse()).toBe(true);
}

describe("createTurnCorrelator pending-header capacity overflow", () => {
  it.each([128, 129] as const)(
    "refuses to confirm a summary before primary settles at peak %i pending headers",
    (peakPendingHeaders) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "primary payload" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "summary payload" }],
      });

      _seedPendingCapacityBoundary({
        correlator,
        peakPendingHeaders,
        includeSummary: true,
      });
      correlator.beginPreparedTurn({ messages: primaryMessages });

      const summaryResult = correlator.correlate({
        correlationToken: "summary-tok",
        payloadHash: summaryHash,
      });
      expect(summaryResult).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

      const primaryResult = correlator.correlate({
        correlationToken: "primary-tok",
        payloadHash: primaryHash,
      });
      expect(primaryResult).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    },
  );

  it("still binds the sole remaining primary at exact 128 pending headers without overflow", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "sole primary" }];
    const primaryHash = hashChatPayload({ messages: primaryMessages });

    _seedPendingCapacityBoundary({
      correlator,
      peakPendingHeaders: 128,
      includeSummary: false,
    });
    correlator.beginPreparedTurn({ messages: primaryMessages });

    const primaryResult = correlator.correlate({
      correlationToken: "primary-tok",
      payloadHash: primaryHash,
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  it.each(["clear", "clearPendingHeader"] as const)(
    "keeps overflow ambiguity active until %s resets it",
    (resetMethod) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "post-overflow turn" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });

      _seedPendingCapacityBoundary({
        correlator,
        peakPendingHeaders: 129,
        includeSummary: true,
      });
      const settledSummary = correlator.correlate({
        correlationToken: "summary-tok",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "settled summary" }],
        }),
      });
      expect(settledSummary).toEqual({ kind: "auxiliary" });

      correlator.recordHeaderToken("candidate-after-drain");
      correlator.beginPreparedTurn({ messages: primaryMessages });
      expect(
        correlator.correlate({
          correlationToken: "candidate-after-drain",
          payloadHash: primaryHash,
        }),
      ).toMatchObject({ kind: "reject-ambiguous" });
      expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

      correlator.clear();
      if (resetMethod === "clearPendingHeader") {
        _seedPendingCapacityBoundary({
          correlator,
          peakPendingHeaders: 129,
          includeSummary: true,
        });
        correlator.clearPendingHeader();
      }
      _expectPrimaryBindsAfterReset({
        correlator,
        token: "fresh-after-reset",
        messages: primaryMessages,
      });
    },
  );

  it("latches chat-correlation-ambiguous when 129-header overflow blocks a summary fetch", async () => {
    const harness = await createTestHarness();
    const { session, getChecksBeforeAttempts } = await createReadySession();
    const correlator = createTurnCorrelator();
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
      correlateAttempt: correlator.correlate,
    });
    registerCleanup(dispose);

    const payload = buildChatPayload({
      messages: [{ role: "user", content: "overflow primary" }],
    });
    _seedPendingCapacityBoundary({
      correlator,
      peakPendingHeaders: 129,
      includeSummary: true,
    });
    correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    const summaryInit = buildJsonPostInit(payload, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "summary-tok",
    });

    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, summaryInit),
      /ambiguous/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    expect(getChecksBeforeAttempts()).toBe(0);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("latches chat-correlation-ambiguous immediately on ambiguous primary reject and blocks retries", async () => {
    const harness = await createTestHarness();
    const { session, getChecksBeforeAttempts } = await createReadySession();
    const correlator = createTurnCorrelator();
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
      correlateAttempt: correlator.correlate,
    });
    registerCleanup(dispose);

    const payload = buildChatPayload({
      messages: [{ role: "user", content: "ambiguous primary" }],
    });
    correlator.recordHeaderToken("primary-tok");
    correlator.recordHeaderToken("summary-tok");
    correlator.beginPreparedTurn({
      messages: payload["messages"] as readonly unknown[],
    });
    const init = buildJsonPostInit(payload, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "primary-tok",
    });

    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      /ambiguous/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(session.signal.aborted).toBe(true);
    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      /ambiguous/i,
    );
    expect(getChecksBeforeAttempts()).toBe(0);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });
});
