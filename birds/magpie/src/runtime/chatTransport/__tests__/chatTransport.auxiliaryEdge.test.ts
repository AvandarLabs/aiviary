import { afterEach, describe, expect, it } from "vitest";
import { estimateInput } from "../../inputIntegrity/inputIntegrity.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import {
  CHAT_COMPLETIONS_URL,
  MAGPIE_TURN_CORRELATION_HEADER,
  createTurnCorrelator,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  buildJsonPostInit,
  createDeferred,
  createSseResponseWithInitialChunk,
  healthyReadiness,
  writeSseResponse,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  installCorrelatedMockTransport,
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

describe("installChatTransport auxiliary stream edge cases", () => {
  it("cleans up null-body auxiliary reservation on complete() rejection without poisoning subsequent normal turns", async () => {
    const harness = await createTestHarness();
    const { session, setCheckHandler } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    let providerCallCount = 0;
    const { capturingFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        providerCallCount += 1;
        return providerCallCount === 1
          ? new Response(null, { status: 204 })
          : undefined;
      },
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const completeGate = createDeferred<ReadinessResult>();
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? completeGate.promise
        : healthyReadiness();
    });

    const callerAbort = new AbortController();
    const nullBodySend = globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
      signal: callerAbort.signal,
    });

    // Wait for `session.complete()` to start, then abort caller mid-check.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    callerAbort.abort(new Error("aborted null-body complete"));
    await expect(nullBodySend).rejects.toThrow(/aborted null-body complete/);
    completeGate.resolve(healthyReadiness());

    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();

    // Subsequent normal turn on the SAME transport must classify and align.
    setCheckHandler(() => {
      return healthyReadiness();
    });
    const smallInitial = buildChatPayload({
      messages: [{ role: "user", content: "tiny" }],
    });
    accounting.begin(smallInitial);
    expect(session.reserveAttempt()).toBe(true);
    const expanded = buildChatPayload({
      messages: [{ role: "user", content: "z".repeat(20_000) }],
    });
    const expectedEstimate = estimateInput(expanded);
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(expanded),
    });
    await normalResp.text();
    accounting.observe({ usage: { prompt_tokens: expectedEstimate } });
    const verdict = accounting.finish({
      input: expectedEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(verdict.kind).toBe("verified");
    expect(verdict.estimate).toBe(expectedEstimate);

    dispose();
  });

  it("classifies overlapping auxiliary calls during beforeAttempt without mutating normal accounting", async () => {
    const harness = await createTestHarness();
    const { session, setCheckHandler } = await createReadySession();
    const { accounting, getBeginCalls, getResetCalls } =
      createTrackedAccounting();
    globalThis.fetch = createCapturingFetch({
      providerPort: harness.providerServer.port,
    }).capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      correlateAttempt: createTurnCorrelator().correlate,
    });
    registerCleanup(dispose);

    const firstGate = createDeferred<ReadinessResult>();
    let requestChecks = 0;
    setCheckHandler((request) => {
      if (request.phase === "request" && (requestChecks += 1) === 1) {
        return firstGate.promise;
      }
      return healthyReadiness();
    });
    const init = buildJsonPostInit(
      buildChatPayload({
        messages: [{ role: "user", content: "Overlapping compaction call." }],
      }),
    );
    const [firstCall, secondCall] = [
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      globalThis.fetch(CHAT_COMPLETIONS_URL, init),
    ];
    firstGate.resolve(healthyReadiness());
    const [firstResp, secondResp] = await Promise.all([firstCall, secondCall]);
    await Promise.all([firstResp.text(), secondResp.text()]);
    expect(getBeginCalls()).toBe(0);
    expect(getResetCalls()).toBe(0);
    expect(session.getSnapshot().isGenerating).toBe(false);
    dispose();
  });

  it("rejects immediately without stalling when combinedSignal is pre-aborted before stream creation", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    let readerCancelled = false;
    const { capturingFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            controller.enqueue(new TextEncoder().encode("chunk"));
          },
          cancel: () => {
            readerCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });
    globalThis.fetch = capturingFetch;

    const callerAbort = new AbortController();
    let checkModelCalls = 0;
    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        checkModelCalls += 1;
        // Abort callerSignal synchronously on post-response lock check.
        if (checkModelCalls === 3) {
          callerAbort.abort(new Error("pre-aborted before passthrough"));
        }
        return true;
      },
    });
    registerCleanup(dispose);

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
      signal: callerAbort.signal,
    });
    const outcome = await Promise.race([
      response.text().then(
        () => {
          return "resolved";
        },
        (error: unknown) => {
          return error instanceof Error ? error.message : String(error);
        },
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve("STALLED");
        }, 150);
      }),
    ]);
    expect(outcome).toMatch(/pre-aborted before passthrough/);
    expect(readerCancelled).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(session.getFailure()).toBeUndefined();

    dispose();
  });

  it("preserves normal-turn and overlapping auxiliary reservations when an auxiliary stream cancels", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const correlator = createTurnCorrelator();
    const dispose = installCorrelatedMockTransport({
      providerPort: harness.providerServer.port,
      session,
      correlator,
      overrideProviderCall: createSseResponseWithInitialChunk,
    });

    const payloadObj = buildChatPayload();
    const init = buildJsonPostInit(payloadObj);
    const streamA = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    const streamB = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    await streamB.body?.cancel("cancel-b");
    expect(session.getSnapshot().isGenerating).toBe(true);
    await streamA.body?.cancel("cancel-a");
    expect(session.getSnapshot().isGenerating).toBe(false);

    const priorAux = await globalThis.fetch(CHAT_COMPLETIONS_URL, init);
    correlator.recordHeaderToken("turn-1");
    correlator.beginPreparedTurn({
      messages: payloadObj["messages"] as readonly unknown[],
    });
    expect(session.reserveAttempt()).toBe(true);
    const normalInit = buildJsonPostInit(payloadObj, {
      [MAGPIE_TURN_CORRELATION_HEADER]: "turn-1",
    });
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, normalInit);
    await priorAux.body?.cancel("late-aux-cancel");
    expect(session.getSnapshot().isGenerating).toBe(true);
    await normalResp.body?.cancel("finish-normal-test");
    session.cancelAttempt();
    expect(session.getSnapshot().isGenerating).toBe(false);
    dispose();
  });

  it("releases unread non-2xx auxiliary responses immediately without poisoning future normal turns", async () => {
    const harness = await createTestHarness();
    let requestIndex = 0;
    harness.setProviderResponder((_hit, response) => {
      requestIndex += 1;
      if (requestIndex === 1) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end('{"error":"busy"}');
        return;
      }
      writeSseResponse({ response, content: "Normal OK" });
    });

    const { session } = await createReadySession();
    const { accounting, getBeginCalls } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    const { capturingFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    // Auxiliary 503 is intentionally left unread (no .text() or .cancel()).
    const unread503 = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    });
    expect(unread503.status).toBe(503);
    expect(session.getSnapshot().isGenerating).toBe(false);

    // Next normal turn on the same transport classifies as normal and aligns.
    const smallPayload = buildChatPayload({
      messages: [{ role: "user", content: "tiny" }],
    });
    accounting.begin(smallPayload);
    expect(session.reserveAttempt()).toBe(true);
    const largePayload = buildChatPayload({
      messages: [{ role: "user", content: "q".repeat(16_000) }],
    });
    const expectedEstimate = estimateInput(largePayload);
    const beginsBeforeNormal = getBeginCalls();
    const normalResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(largePayload),
    });
    await normalResp.text();
    expect(getBeginCalls()).toBe(beginsBeforeNormal + 1);
    accounting.observe({ usage: { prompt_tokens: expectedEstimate } });
    expect(
      accounting.finish({
        input: expectedEstimate,
        cacheRead: 0,
        cacheWrite: 0,
      }).estimate,
    ).toBe(expectedEstimate);

    await unread503.body?.cancel();
    dispose();
  });
});
