import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  createDeferred,
  healthyReadiness,
} from "./chatTransportClockHelpers.ts";
import { createCapturingFetch } from "./chatTransportFetchHelpers.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

describe("installChatTransport fetch overrides, passthrough, and admission snapshots", () => {
  it("replaces fetch wrappers across successive, overlapping, and external overrides without stacking or clobbering newer owners", async () => {
    const harness = await createTestHarness();
    const { session: session1 } = await createReadySession();
    const { session: session2 } = await createReadySession();
    const { accounting: accounting1 } = createTrackedAccounting();
    const { accounting: accounting2 } = createTrackedAccounting();
    const dispatcher1 = createManagedDispatcher();
    const dispatcher2 = createManagedDispatcher();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    const originalFetch = capturingFetch;
    globalThis.fetch = originalFetch;

    // Serial install -> dispose -> verify idempotence and stale denial.
    const disposeFirstSerial = installChatTransport({
      session: session1,
      accounting: accounting1,
      dispatcher: dispatcher1,
      checkModel: () => {
        return true;
      },
    });
    const capturedFirstWrapper = globalThis.fetch;
    expect(capturedFirstWrapper).not.toBe(originalFetch);

    disposeFirstSerial();
    disposeFirstSerial();
    expect(globalThis.fetch).toBe(originalFetch);

    await expect(
      capturedFirstWrapper(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildChatPayload()),
      }),
    ).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);

    // Overlapping install: session 2 replaces session 1 before dispose1 runs.
    const disposeOverlap1 = installChatTransport({
      session: session1,
      accounting: accounting1,
      dispatcher: dispatcher1,
      checkModel: () => {
        return true;
      },
    });
    const overlapWrapper1 = globalThis.fetch;

    const disposeOverlap2 = installChatTransport({
      session: session2,
      accounting: accounting2,
      dispatcher: dispatcher2,
      checkModel: () => {
        return true;
      },
    });
    const overlapWrapper2 = globalThis.fetch;
    expect(overlapWrapper2).not.toBe(overlapWrapper1);

    disposeOverlap1();
    expect(globalThis.fetch).toBe(overlapWrapper2);

    await expect(
      overlapWrapper1(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildChatPayload()),
      }),
    ).rejects.toThrow(/active/i);
    expect(providerCalls).toHaveLength(0);

    expect(session2.reserveAttempt()).toBe(true);
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]?.dispatcher).toBe(dispatcher2);

    disposeOverlap2();
    expect(globalThis.fetch).toBe(originalFetch);

    // External fetch replacement is never overwritten by an older dispose().
    const disposeExternal = installChatTransport({
      session: session2,
      accounting: accounting2,
      dispatcher: dispatcher2,
      checkModel: () => {
        return true;
      },
    });
    const externalFetch: typeof fetch = (input, init) => {
      return originalFetch(input, init);
    };
    globalThis.fetch = externalFetch;
    disposeExternal();
    expect(globalThis.fetch).toBe(externalFetch);
  });

  it("delegates unrelated trusted extension fetches and Ollama control endpoints unchanged", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    // Unrelated server redirects to prove unrelated fetches keep follow mode.
    harness.setUnrelatedResponder((hit, response) => {
      if (hit.url === "/ext-redirect") {
        response.writeHead(302, {
          location: `${harness.unrelatedServer.url}/ext-final`,
        });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ ok: true, path: hit.url, body: hit.bodyText }),
      );
    });

    const dispose = installChatTransport({
      session,
      accounting,
      dispatcher,
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const redirectedExt = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ext-redirect`,
    );
    expect(redirectedExt.status).toBe(200);
    expect(await redirectedExt.json()).toEqual({
      ok: true,
      path: "/ext-final",
      body: "",
    });

    // Unrelated extension POST stays intact even when session is latched.
    session.fail({
      available: false,
      code: "test-latch",
      message: "Session blocked.",
      fix: "Relaunch Magpie.",
    });
    const postExt = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ext-webhook`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "status" }),
      },
    );
    expect(postExt.status).toBe(200);
    expect(await postExt.json()).toEqual({
      ok: true,
      path: "/ext-webhook",
      body: '{"event":"status"}',
    });

    // Ollama control `/api/tags` passes through untouched (never deadlocks).
    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [] }));
    });
    const tagsResponse = await globalThis.fetch(
      `${MAGPIE_MODEL.origin}/api/tags`,
    );
    expect(tagsResponse.status).toBe(200);
    expect(await tagsResponse.json()).toEqual({ models: [] });
    expect(
      providerCalls.filter(({ url }) => {
        return url === CHAT_COMPLETIONS_URL;
      }),
    ).toHaveLength(0);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  it("snapshots mutable URL, init, Headers, and Uint8Array bytes at admission across async wait", async () => {
    const harness = await createTestHarness();
    const { session, setCheckHandler } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const gate = createDeferred<ReadinessResult>();
    setCheckHandler(() => {
      return gate.promise;
    });
    const dispose = installChatTransport({
      session,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const originalJson = JSON.stringify(buildChatPayload());
    const mutableUrl = new URL(CHAT_COMPLETIONS_URL);
    const mutableHeaders = new Headers({
      "content-type": "application/json",
      "x-snapshot-check": "original",
    });
    const mutableBytes = new TextEncoder().encode(originalJson);
    const mutableInit: RequestInit = {
      method: "POST",
      headers: mutableHeaders,
      body: mutableBytes,
    };

    expect(session.reserveAttempt()).toBe(true);
    const pending = globalThis.fetch(mutableUrl, mutableInit);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    mutableUrl.port = String(harness.sinkServer.port);
    mutableUrl.pathname = "/hijacked";
    mutableInit.method = "GET";
    mutableHeaders.set("x-snapshot-check", "mutated");
    mutableHeaders.set("x-injected", "evil");
    mutableBytes.fill(0x20);
    mutableInit.body = JSON.stringify({ model: "other-model", messages: [] });

    gate.resolve(healthyReadiness());
    await (await pending).text();

    expect(harness.sinkRequests).toHaveLength(0);
    expect(providerCalls[0]?.url).toBe(CHAT_COMPLETIONS_URL);
    expect(providerCalls[0]?.method).toBe("POST");
    expect(providerCalls[0]?.headers["x-snapshot-check"]).toBe("original");
    expect(providerCalls[0]?.headers["x-injected"]).toBeUndefined();
    expect(providerCalls[0]?.bodyText).toBe(originalJson);
    expect(harness.providerHits[0]?.bodyText).toBe(originalJson);
    dispose();
  });

  it("snapshots mutable Request headers at admission across async readiness wait", async () => {
    const harness = await createTestHarness();
    const { session, setCheckHandler } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const gate = createDeferred<ReadinessResult>();
    setCheckHandler(() => {
      return gate.promise;
    });
    const dispose = installChatTransport({
      session,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const originalJson = JSON.stringify(buildChatPayload());
    const mutableRequest = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-req-header": "before-wait",
      },
      body: originalJson,
    });
    expect(session.reserveAttempt()).toBe(true);
    const pending = globalThis.fetch(mutableRequest);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    mutableRequest.headers.set("x-req-header", "mutated-during-wait");
    gate.resolve(healthyReadiness());
    await (await pending).text();

    expect(providerCalls[0]?.headers["x-req-header"]).toBe("before-wait");
    expect(providerCalls[0]?.bodyText).toBe(originalJson);
    expect(mutableRequest.bodyUsed).toBe(false);
    dispose();
  });
});
