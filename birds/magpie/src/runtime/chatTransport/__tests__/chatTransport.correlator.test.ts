import { afterEach, describe, expect, it } from "vitest";
import type { InputAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import type {
  ChildSession,
  SessionCheckRequest,
} from "../../session/session.ts";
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
  createDeferred,
  healthyReadiness,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  installCorrelatedMockTransport,
  postChatAndRead,
} from "./chatTransportFetchHelpers.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

function _installGatedCorrelatedTransport(
  options: Readonly<{
    providerPort: number;
    session: ChildSession;
    accounting: InputAccounting;
    correlator: ReturnType<typeof createTurnCorrelator>;
    setCheckHandler: (
      handler: (
        request: Readonly<SessionCheckRequest>,
      ) => Promise<ReadinessResult> | ReadinessResult,
    ) => void;
  }>,
) {
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: options.providerPort,
  });
  globalThis.fetch = capturingFetch;
  const firstGate = createDeferred<ReadinessResult>();
  let requestChecks = 0;
  options.setCheckHandler((request) => {
    return request.phase === "request" && (requestChecks += 1) === 1
      ? firstGate.promise
      : healthyReadiness();
  });
  const dispose = installChatTransport({
    session: options.session,
    accounting: options.accounting,
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
    correlateAttempt: options.correlator.correlate,
  });
  registerCleanup(dispose);
  return { firstGate, providerCalls, dispose };
}

describe("createTurnCorrelator primary and auxiliary attribution", () => {
  it("rejects duplicate primary correlation during in-flight primary attempt before mutating counts", async () => {
    const harness = await createTestHarness();
    const { session, setCheckHandler } = await createReadySession();
    const { accounting, getBeginCalls } = createTrackedAccounting();
    const correlator = createTurnCorrelator();
    const { firstGate, providerCalls, dispose } =
      _installGatedCorrelatedTransport({
        providerPort: harness.providerServer.port,
        session,
        accounting,
        correlator,
        setCheckHandler,
      });

    correlator.recordHeaderToken("dup-token");
    correlator.beginPreparedTurn({
      messages: buildChatPayload()["messages"] as readonly unknown[],
    });
    expect(session.reserveAttempt()).toBe(true);
    const hdr = { [MAGPIE_TURN_CORRELATION_HEADER]: "dup-token" };
    const large = buildChatPayload({
      messages: [{ role: "user", content: "x".repeat(40_000) }],
    });
    const primaryPending = globalThis.fetch(
      CHAT_COMPLETIONS_URL,
      buildJsonPostInit(large, hdr),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(getBeginCalls()).toBe(1);
    const dup = buildChatPayload({
      messages: [{ role: "user", content: "tiny overlapping call" }],
    });
    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, buildJsonPostInit(dup, hdr)),
      /ambiguous|duplicate/i,
    );
    expect(session.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(getBeginCalls()).toBe(1);
    firstGate.resolve(healthyReadiness());
    await expectTerminalBlockResponse(primaryPending, /ambiguous|duplicate/i);
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("does not grant primary attribution to an identical-payload headerless request when a nonce was issued", () => {
    const correlator = createTurnCorrelator();
    const messages = [{ role: "user", content: "identical payload" }];
    correlator.recordHeaderToken("primary-nonce");
    correlator.beginPreparedTurn({ messages });

    const payloadHash = hashChatPayload({ messages });
    const headerless = correlator.correlate({
      correlationToken: undefined,
      payloadHash,
    });
    expect(headerless).toEqual({ kind: "auxiliary" });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);

    const tagged = correlator.correlate({
      correlationToken: "primary-nonce",
      payloadHash,
    });
    expect(tagged.kind).toBe("primary");
    if (tagged.kind === "primary") {
      tagged.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  it("recognizes a fresh Magpie nonce issued during a prepared turn as an auxiliary operation while rejecting unknown tokens", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "primary prompt" }];
    const summaryMessages = [{ role: "user", content: "compact summary" }];
    correlator.recordHeaderToken("primary-1");
    correlator.beginPreparedTurn({ messages: primaryMessages });
    correlator.recordHeaderToken("summary-2");

    const summaryHash = hashChatPayload({ messages: summaryMessages });
    expect(
      correlator.correlate({
        correlationToken: "summary-2",
        payloadHash: summaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(
      correlator.correlate({
        correlationToken: "summary-2",
        payloadHash: summaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(
      correlator.correlate({
        correlationToken: "forged-3",
        payloadHash: summaryHash,
      }),
    ).toMatchObject({ kind: "reject-ambiguous" });
    expect(
      correlator.correlate({
        correlationToken: "primary-1",
        payloadHash: hashChatPayload({ messages: primaryMessages }),
      }).kind,
    ).toBe("primary");
  });

  it("keeps identical-payload headerless auxiliary and tagged overlapping summary isolated from primary transport counts", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { getBeginCalls } = createTrackedAccounting();
    const correlator = createTurnCorrelator();
    const dispose = installCorrelatedMockTransport({
      providerPort: harness.providerServer.port,
      session,
      correlator,
    });

    const primary = buildChatPayload({
      messages: [{ role: "user", content: "shared prompt" }],
    });
    const summary = buildChatPayload({
      messages: [{ role: "user", content: "compaction summary" }],
    });
    correlator.recordHeaderToken("primary-t1");
    correlator.beginPreparedTurn({
      messages: primary["messages"] as readonly unknown[],
    });
    correlator.recordHeaderToken("summary-t2");
    expect(session.reserveAttempt()).toBe(true);

    await postChatAndRead(primary);
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    await postChatAndRead(summary, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "summary-t2",
    });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
    expect(getBeginCalls()).toBe(0);

    await postChatAndRead(primary, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "primary-t1",
    });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
    session.cancelAttempt();
    dispose();
  });

  it("retains a live pending primary nonce across an unrelated headerless fetch and another header hook", () => {
    const correlator = createTurnCorrelator();
    const preparedPrimary = [{ role: "user", content: "primary prompt" }];
    const editedPrimary = [{ role: "user", content: "edited primary prompt" }];

    correlator.recordHeaderToken("primary-live");
    expect(
      correlator.correlate({
        correlationToken: undefined,
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "unrelated filtered fetch" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });

    correlator.recordHeaderToken("aux-2");
    expect(
      correlator.correlate({
        correlationToken: "aux-2",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "second tagged aux" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });

    correlator.beginPreparedTurn({ messages: preparedPrimary });
    const primaryResult = correlator.correlate({
      correlationToken: "primary-live",
      payloadHash: hashChatPayload({ messages: editedPrimary }),
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      expect(primaryResult.shouldRecomputeEstimate).toBe(true);
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
  });

  it("retires standalone nonces via lifecycle clear or idle scoping without affecting a transformed primary", () => {
    const correlator = createTurnCorrelator();
    const preparedPrimary = [{ role: "user", content: "primary prompt" }];
    const editedPrimary = [{ role: "user", content: "transformed primary" }];

    correlator.recordAuxiliaryHeaderToken("idle-summary");
    correlator.recordHeaderToken("abandoned-summary");
    correlator.clearPendingHeader();

    correlator.recordHeaderToken("primary-1");
    correlator.beginPreparedTurn({ messages: preparedPrimary });
    const primaryResult = correlator.correlate({
      correlationToken: "primary-1",
      payloadHash: hashChatPayload({ messages: editedPrimary }),
    });
    expect(primaryResult.kind).toBe("primary");
    if (primaryResult.kind === "primary") {
      expect(primaryResult.shouldRecomputeEstimate).toBe(true);
      primaryResult.onAttemptSettled(true);
    }
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(true);
    expect(
      correlator.correlate({
        correlationToken: "abandoned-summary",
        payloadHash: hashChatPayload({
          messages: [{ role: "user", content: "late summary" }],
        }),
      }),
    ).toEqual({ kind: "auxiliary" });
  });

  it("still leaves a header-filtered primary unconfirmed after a retired standalone summary", () => {
    const correlator = createTurnCorrelator();
    const primaryMessages = [{ role: "user", content: "unconfirmed primary" }];
    const primaryHash = hashChatPayload({ messages: primaryMessages });

    correlator.recordHeaderToken("summary-abandoned");
    correlator.clearPendingHeader();
    correlator.recordHeaderToken("primary-filtered");
    correlator.beginPreparedTurn({ messages: primaryMessages });

    expect(
      correlator.correlate({
        correlationToken: undefined,
        payloadHash: primaryHash,
      }),
    ).toEqual({ kind: "auxiliary" });
    expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
  });
});
