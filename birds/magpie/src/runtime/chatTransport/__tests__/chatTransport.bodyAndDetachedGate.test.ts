import { afterEach, describe, expect, it } from "vitest";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  createStalledStreamRequest,
  settleOrStall,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type { RecordedProviderCall } from "./chatTransportFixture.types.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

async function _assertReplacementTransportRestoresOnQuit(
  options: Readonly<{
    session2: Readonly<ChildSession>;
    capturingFetch: typeof fetch;
    providerCalls: readonly RecordedProviderCall[];
  }>,
): Promise<void> {
  const dispose2 = installChatTransport({
    session: options.session2,
    accounting: createTrackedAccounting().accounting,
    dispatcher: createManagedDispatcher(),
    checkModel: () => {
      return true;
    },
  });
  expect(options.session2.reserveAttempt()).toBe(true);
  const healthyResp = await postDefaultChat();
  expect(healthyResp.status).toBe(200);
  await healthyResp.text();
  expect(options.providerCalls).toHaveLength(1);
  dispose2();
  expect(globalThis.fetch).toBe(options.capturingFetch);
}

describe("installChatTransport body inheritance, stalled reads, and detached gate", () => {
  it("inherits a valid Request POST body when init.body is null and rejects genuinely missing bodies", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const payloadJson = JSON.stringify(buildChatPayload());
    const requestWithBody = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payloadJson,
    });
    const inherited = await globalThis.fetch(requestWithBody, { body: null });
    expect(inherited.status).toBe(200);
    await inherited.text();
    expect(providerCalls[0]?.bodyText).toBe(payloadJson);
    expect(session.getFailure()).toBeUndefined();

    await expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, { method: "POST", body: null }),
      /missing or unsupported body/i,
    );
    expect(session.getFailure()?.code).toBe("chat-invalid-payload");
    dispose();
  });

  it("rejects a bodyless Request with init.body === null as chat-invalid-payload", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    globalThis.fetch = createCapturingFetch({
      providerPort: harness.providerServer.port,
    }).capturingFetch;
    const dispose = installChatTransport({
      session,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const emptyRequest = new Request(CHAT_COMPLETIONS_URL, { method: "POST" });
    await expectTerminalBlockResponse(
      globalThis.fetch(emptyRequest, { body: null }),
      /missing or unsupported body/i,
    );
    expect(session.getFailure()?.code).toBe("chat-invalid-payload");
    dispose();
  });

  it("settles stalled cloned Request body read on session disposal", async () => {
    const harness = await createTestHarness();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const { session } = await createReadySession();
    const dispose = installChatTransport({
      session,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    const pending = globalThis.fetch(createStalledStreamRequest());
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    await session.dispose();
    expect(await settleOrStall(pending)).toMatch(/disposed|active/i);
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(0);
    dispose();
  });

  it("settles stalled cloned Request body read on transport disposal or caller abort", async () => {
    const harness = await createTestHarness();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;
    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const disposeTransport = installChatTransport({
      session,
      accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    const pendingDispose = globalThis.fetch(createStalledStreamRequest());
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    disposeTransport();
    expect(await settleOrStall(pendingDispose)).toMatch(/active/i);

    const disposeAbort = installChatTransport({
      session,
      accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    const callerAbort = new AbortController();
    const pendingAbort = globalThis.fetch(
      createStalledStreamRequest(callerAbort.signal),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    callerAbort.abort(new Error("caller aborted body read"));
    expect(await settleOrStall(pendingAbort)).toMatch(
      /caller aborted body read/,
    );
    expect(session.getFailure()).toBeUndefined();
    expect(providerCalls).toHaveLength(0);
    disposeAbort();
  });

  it("retains a detached fail-closed admission gate across replacement until final quit", async () => {
    const harness = await createTestHarness();
    const { session: session1 } = await createReadySession();
    const { session: session2 } = await createReadySession();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
    });
    globalThis.fetch = capturingFetch;

    const gateBlockReasons: string[] = [];
    const dispose1 = installChatTransport({
      session: session1,
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
      onGateBlocked: () => {
        gateBlockReasons.push("blocked");
        return new Error("Magpie detached admission gate blocked send.");
      },
    });
    const wrapper1 = globalThis.fetch;

    dispose1({ keepGate: true });
    expect(globalThis.fetch).not.toBe(capturingFetch);
    expect(globalThis.fetch).not.toBe(wrapper1);
    await expectTerminalBlockResponse(
      postDefaultChat(),
      "Magpie detached admission gate blocked send.",
    );
    expect(gateBlockReasons).toEqual(["blocked"]);
    expect(providerCalls).toHaveLength(0);

    const unrelated = await globalThis.fetch(
      `${harness.unrelatedServer.url}/ping`,
    );
    expect(unrelated.status).toBe(200);
    await unrelated.text();
    await _assertReplacementTransportRestoresOnQuit({
      session2,
      capturingFetch,
      providerCalls,
    });
  });
});
