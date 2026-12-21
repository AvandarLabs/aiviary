import { afterEach, describe, expect, it } from "vitest";
import { estimateInput } from "../../inputIntegrity/inputIntegrity.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import type { ChatModelCheckResult } from "../chatTransport.ts";
import {
  buildChatPayload,
  createDeferred,
  driftFailureReadiness,
  healthyReadiness,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type { TestHarness } from "./chatTransportFixture.types.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

async function _setup503DriftTransport(harness: Readonly<TestHarness>) {
  let httpAttempts = 0;
  harness.setProviderResponder((_hit, response) => {
    httpAttempts += 1;
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "temporarily unavailable" }));
  });
  const ready = await createReadySession();
  const tracked = createTrackedAccounting();
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: harness.providerServer.port,
  });
  globalThis.fetch = capturingFetch;
  const dispose = installChatTransport({
    session: ready.session,
    accounting: tracked.accounting,
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
  });
  registerCleanup(dispose);
  return {
    ...ready,
    ...tracked,
    capturingFetch,
    providerCalls,
    dispose,
    getHttpAttempts: () => {
      return httpAttempts;
    },
  };
}

async function _setupControllableGateTransport(harness: Readonly<TestHarness>) {
  const { session, setCheckHandler } = await createReadySession();
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: harness.providerServer.port,
  });
  globalThis.fetch = capturingFetch;
  let isModelValid: ChatModelCheckResult = true;
  let isOwnerCurrent = true;
  const dispose = installChatTransport({
    session: {
      ...session,
      isCurrent: () => {
        return isOwnerCurrent && session.isCurrent();
      },
    },
    accounting: createTrackedAccounting().accounting,
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return isModelValid;
    },
  });
  registerCleanup(dispose);
  return {
    session,
    setCheckHandler,
    providerCalls,
    dispose,
    setOwnerCurrent: (value: boolean) => {
      isOwnerCurrent = value;
    },
    setModelValid: (value: ChatModelCheckResult) => {
      isModelValid = value;
    },
  };
}

describe("installChatTransport retries, gate rechecks, and payload alignment", () => {
  it("rechecks residency and resets accounting on retry, stopping before send on drift after 503", async () => {
    const harness = await createTestHarness();
    const setup = await _setup503DriftTransport(harness);
    const clientCapturedFetch = globalThis.fetch;
    expect(setup.session.reserveAttempt()).toBe(true);
    const body = JSON.stringify(buildChatPayload());
    const firstResponse = await postDefaultChat(clientCapturedFetch, body);
    expect(firstResponse.status).toBe(503);
    await firstResponse.text();
    expect(setup.getHttpAttempts()).toBe(1);

    setup.setCheckHandler(driftFailureReadiness);
    await expectTerminalBlockResponse(
      postDefaultChat(clientCapturedFetch, body),
      /disappeared/i,
    );
    await expectTerminalBlockResponse(
      postDefaultChat(clientCapturedFetch, body),
    );
    expect(harness.sinkRequests).toHaveLength(0);
    expect(harness.proxyRequests).toHaveLength(0);
    expect(
      setup.providerCalls.map((call) => {
        return call.url;
      }),
    ).toEqual([CHAT_COMPLETIONS_URL]);
    expect(setup.getChecksBeforeAttempts()).toBe(2);
    expect(setup.getResetCalls()).toBe(0);
    setup.dispose();
    expect(globalThis.fetch).toBe(setup.capturingFetch);
  });

  it("preserves retry semantics on ordinary network errors and distinguishes caller cancellation", async () => {
    const harness = await createTestHarness();
    const { session, getChecksBeforeAttempts } = await createReadySession();
    const { accounting, getResetCalls } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    let providerCallIndex = 0;
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        providerCallIndex += 1;
        if (providerCallIndex === 1) {
          throw new TypeError("fetch failed: ECONNRESET");
        }
        return undefined;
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

    expect(session.reserveAttempt()).toBe(true);
    const body = JSON.stringify(buildChatPayload());

    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(session.getFailure()).toBeUndefined();

    const retryResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(retryResponse.status).toBe(200);
    await retryResponse.text();
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(2);
    expect(getChecksBeforeAttempts()).toBe(2);
    expect(getResetCalls()).toBe(0);

    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));
    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/user cancelled/);
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(2);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  it("rechecks ownership, lock, latch, and cancellation after beforeAttempt before invoking fetch", async () => {
    const harness = await createTestHarness();
    const setup = await _setupControllableGateTransport(harness);

    const ownershipGate = createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return ownershipGate.promise;
    });
    expect(setup.session.reserveAttempt()).toBe(true);
    const staleSend = postDefaultChat();
    setup.setOwnerCurrent(false);
    ownershipGate.resolve(healthyReadiness());
    await expect(staleSend).rejects.toThrow(/active/i);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeUndefined();

    setup.setOwnerCurrent(true);
    const lockGate = createDeferred<ReadinessResult>();
    setup.setCheckHandler(() => {
      return lockGate.promise;
    });
    const driftedSend = postDefaultChat();
    setup.setModelValid({ ok: false, reason: "Model baseUrl drifted." });
    lockGate.resolve(healthyReadiness());
    await expectTerminalBlockResponse(driftedSend, /drift|lock/i);
    expect(setup.providerCalls).toHaveLength(0);
    expect(setup.session.getFailure()).toBeDefined();
    setup.dispose();
  });

  it("aligns hook estimates with final transformed messages and tools without rewriting wire bytes", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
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

    // Magpie's `before_provider_request` runs first with small initial payload.
    const initialPayload = buildChatPayload({
      messages: [{ role: "user", content: "short" }],
    });
    const initialEstimate = accounting.begin(initialPayload);
    expect(session.reserveAttempt()).toBe(true);

    // A later explicit extension expands messages and adds tools.
    const expandedContent = "x".repeat(40_000);
    const transformedPayload = buildChatPayload({
      messages: [
        { role: "system", content: "System context." },
        { role: "user", content: expandedContent },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    const expectedFinalEstimate = estimateInput(transformedPayload);
    expect(expectedFinalEstimate).toBeGreaterThan(initialEstimate + 5000);

    const exactWireBody = JSON.stringify(transformedPayload);
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: exactWireBody,
    });
    expect(response.status).toBe(200);
    await response.text();

    // Wire bytes must remain completely untouched.
    expect(harness.providerHits[0]?.bodyText).toBe(exactWireBody);

    // Reconcile against the aligned final estimate, not the small initial one.
    accounting.observe({
      usage: { prompt_tokens: expectedFinalEstimate - 500 },
    });
    const verdict = accounting.finish({
      input: expectedFinalEstimate - 500,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(verdict.kind).toBe("verified");
    expect(verdict.estimate).toBe(expectedFinalEstimate);

    dispose();
  });
});
