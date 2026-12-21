import {
  Dispatcher1Wrapper,
  EnvHttpProxyAgent,
  getGlobalDispatcher,
} from "undici";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import { buildChatPayload } from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type { TestHarness } from "./chatTransportFixture.types.ts";
import {
  NATIVE_FETCH,
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
  setProxyEnv,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

async function _proveRedirectSinkControl(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    redirectStatus: 301 | 302 | 303 | 307 | 308;
    sinkTargetUrl: string;
  }>,
): Promise<void> {
  options.harness.setProviderResponder((_hit, response) => {
    response.writeHead(options.redirectStatus, {
      location: options.sinkTargetUrl,
    });
    response.end("redirecting");
  });
  const positiveResponse = await NATIVE_FETCH(
    `${options.harness.providerServer.url}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    },
  );
  expect(await positiveResponse.text()).toBe("SINK_REACHED");
  expect(options.harness.sinkRequests).toHaveLength(1);
  options.harness.resetCounters();
}

describe("installChatTransport wire preservation, redirects, and proxy bypass", () => {
  it("preserves string, URL, Request, Uint8Array, and Blob payloads, headers, SSE streaming, and global dispatcher", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    const globalDispatcherBefore = getGlobalDispatcher();
    const { capturingFetch, providerCalls } = createCapturingFetch({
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

    const payloadBody = JSON.stringify(buildChatPayload());
    const customHeaders = {
      "content-type": "application/json",
      authorization: "Bearer ollama",
      "x-magpie-wire-check": "exact-value",
    };

    let callerRequest: Request | undefined;
    const inputs: Array<{ label: string; call: () => Promise<Response> }> = [
      {
        label: "string",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
        },
      },
      {
        label: "URL",
        call: () => {
          return globalThis.fetch(new URL(CHAT_COMPLETIONS_URL), {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
        },
      },
      {
        label: "Request",
        call: () => {
          callerRequest = new Request(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: payloadBody,
          });
          return globalThis.fetch(callerRequest);
        },
      },
      {
        label: "Uint8Array",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: new TextEncoder().encode(payloadBody),
          });
        },
      },
      {
        label: "Blob",
        call: () => {
          return globalThis.fetch(CHAT_COMPLETIONS_URL, {
            method: "POST",
            headers: customHeaders,
            body: new Blob([payloadBody], { type: "application/json" }),
          });
        },
      },
    ];

    await inputs.reduce<Promise<void>>(async (chain, entry) => {
      await chain;
      expect(session.reserveAttempt()).toBe(true);
      const response = await entry.call();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      const text = await response.text();
      expect(text).toContain('"content":"OK"');
      expect(text).toContain("data: [DONE]");
      session.cancelAttempt();
    }, Promise.resolve());

    expect(providerCalls).toHaveLength(5);
    providerCalls.forEach((call) => {
      expect(call.url).toBe(CHAT_COMPLETIONS_URL);
      expect(call.method).toBe("POST");
      expect(call.bodyText).toBe(payloadBody);
      expect(call.headers["authorization"]).toBe("Bearer ollama");
      expect(call.headers["x-magpie-wire-check"]).toBe("exact-value");
      expect(call.redirect).toBe("manual");
      expect(call.dispatcher).toBe(dispatcher);
    });
    expect(callerRequest?.bodyUsed).toBe(false);
    expect(harness.providerHits).toHaveLength(5);
    harness.providerHits.forEach((hit) => {
      expect(hit.bodyText).toBe(payloadBody);
      expect(hit.headers["x-magpie-wire-check"]).toBe("exact-value");
    });
    expect(getGlobalDispatcher()).toBe(globalDispatcherBefore);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });

  it.each([301, 302, 303, 307, 308] as const)(
    "denies HTTP %i redirects after proving the sink is reachable, latches failure, and blocks retries",
    async (redirectStatus) => {
      const harness = await createTestHarness();
      const sinkTargetUrl = `${harness.sinkServer.url}/redirect-target-${redirectStatus}`;
      await _proveRedirectSinkControl({
        harness,
        redirectStatus,
        sinkTargetUrl,
      });

      const { session, getChecksBeforeAttempts } = await createReadySession();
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

      expect(session.reserveAttempt()).toBe(true);
      await expectTerminalBlockResponse(postDefaultChat(), /redirect/i);
      expect(harness.sinkRequests).toHaveLength(0);
      expect(
        providerCalls.map(({ url }) => {
          return url;
        }),
      ).toEqual([CHAT_COMPLETIONS_URL]);
      const latched = session.getFailure();
      expect(latched?.code).toBe("chat-redirect-denied");
      expect(latched?.message).not.toContain(sinkTargetUrl);

      await expectTerminalBlockResponse(postDefaultChat());
      expect(harness.sinkRequests).toHaveLength(0);
      expect(providerCalls).toHaveLength(1);
      expect(getChecksBeforeAttempts()).toBe(1);
      dispose();
      expect(globalThis.fetch).toBe(capturingFetch);
    },
  );

  it("bypasses HTTP_PROXY and decoy proxy listeners using the private direct dispatcher", async () => {
    const harness = await createTestHarness();
    setProxyEnv(harness.proxyServer.url);
    const proxyAgent = new Dispatcher1Wrapper(
      new EnvHttpProxyAgent({ proxyTunnel: true }),
    );
    registerCleanup(() => {
      return proxyAgent.close();
    });

    // Positive control: prove proxy env + EnvHttpProxyAgent hits proxy.
    const { capturingFetch: unguardedProxyFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      defaultDispatcher: proxyAgent,
    });
    await expect(
      unguardedProxyFetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildChatPayload()),
      }),
    ).rejects.toThrow();
    expect(harness.proxyRequests.length).toBeGreaterThanOrEqual(1);
    harness.resetCounters();

    const { session } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    const { capturingFetch, providerCalls } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      defaultDispatcher: proxyAgent,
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
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("data: [DONE]");
    expect(harness.proxyRequests).toHaveLength(0);
    expect(harness.sinkRequests).toHaveLength(0);
    expect(
      providerCalls.map(({ url }) => {
        return url;
      }),
    ).toEqual([CHAT_COMPLETIONS_URL]);

    dispose();
    expect(globalThis.fetch).toBe(capturingFetch);
  });
});
