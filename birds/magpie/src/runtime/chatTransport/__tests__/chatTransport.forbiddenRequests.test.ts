import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { InputAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import type { ChatTransportCleanup } from "../chatTransport.ts";
import {
  buildChatPayload,
  createDeferred,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type {
  ForbiddenRequestCase,
  TestHarness,
} from "./chatTransportFixture.types.ts";
import {
  createManagedDispatcher,
  createReadySession,
  createTestHarness,
  createTrackedAccounting,
  registerCleanup,
  runCleanups,
} from "./chatTransportServerHelpers.ts";

afterEach(runCleanups);

function _buildForbiddenUrlCases(sinkUrl: string): ForbiddenRequestCase[] {
  return [
    {
      name: "URL credentials",
      url: "http://secretuser:secretpass@127.0.0.1:11434/v1/chat/completions",
      forbiddenLeak: "secretpass",
    },
    { name: "query string", url: `${CHAT_COMPLETIONS_URL}?extra=1` },
    { name: "empty trailing query mark", url: `${CHAT_COMPLETIONS_URL}?` },
    { name: "URL hash fragment", url: `${CHAT_COMPLETIONS_URL}#frag` },
    {
      name: "localhost alternate host",
      url: "http://localhost:11434/v1/chat/completions",
    },
    {
      name: "IPv6 loopback alternate host",
      url: "http://[::1]:11434/v1/chat/completions",
    },
    {
      name: "HTTPS protocol drift",
      url: "https://127.0.0.1:11434/v1/chat/completions",
    },
    {
      name: "alternate port endpoint drift",
      url: `${sinkUrl}/v1/chat/completions`,
    },
    {
      name: "non-chat /v1/models path on Ollama loopback",
      url: "http://127.0.0.1:11434/v1/models",
    },
  ];
}

function _buildForbiddenBodyCases(sinkUrl: string): ForbiddenRequestCase[] {
  return [
    {
      name: "changed ctx baseUrl on custom path",
      url: `${sinkUrl}/custom-provider/run`,
      checkModel: () => {
        return { ok: false, baseUrl: `${sinkUrl}/custom-provider` };
      },
    },
    {
      name: "GET method instead of POST",
      url: CHAT_COMPLETIONS_URL,
      method: "GET",
    },
    {
      name: "wrong payload model",
      url: CHAT_COMPLETIONS_URL,
      body: JSON.stringify(buildChatPayload({ model: "other-model" })),
    },
    {
      name: "tagged :latest payload model instead of exact fixed id",
      url: CHAT_COMPLETIONS_URL,
      body: JSON.stringify(
        buildChatPayload({ model: `${MAGPIE_MODEL.id}:latest` }),
      ),
    },
    {
      name: "malformed JSON body",
      url: CHAT_COMPLETIONS_URL,
      body: "{not-json",
    },
    {
      name: "invalid UTF-8 binary body",
      url: CHAT_COMPLETIONS_URL,
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    },
    {
      name: "invalid model lock on fixed URL",
      url: CHAT_COMPLETIONS_URL,
      checkModel: () => {
        return false;
      },
    },
  ];
}

function _buildForbiddenInit(
  testCase: Readonly<ForbiddenRequestCase>,
): RequestInit {
  const method = testCase.method ?? "POST";
  return method === "GET"
    ? { method }
    : {
        method,
        headers: { "content-type": "application/json" },
        body: testCase.body ?? JSON.stringify(buildChatPayload()),
      };
}

async function _assertForbiddenRequestCase(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    testCase: Readonly<ForbiddenRequestCase>;
  }>,
): Promise<void> {
  const { harness, testCase } = options;
  harness.resetCounters();
  const { session } = await createReadySession();
  const { capturingFetch, providerCalls } = createCapturingFetch({
    providerPort: harness.providerServer.port,
  });
  globalThis.fetch = capturingFetch;
  const dispose = installChatTransport({
    session,
    accounting: createTrackedAccounting().accounting,
    dispatcher: createManagedDispatcher(),
    checkModel:
      testCase.checkModel ??
      (() => {
        return true;
      }),
  });
  const blockedMessage = await expectTerminalBlockResponse(
    globalThis.fetch(testCase.url, _buildForbiddenInit(testCase)),
  );
  if (testCase.forbiddenLeak !== undefined) {
    expect(blockedMessage).not.toContain(testCase.forbiddenLeak);
    expect(session.getFailure()?.message).not.toContain(testCase.forbiddenLeak);
  }
  expect(providerCalls, `zero sends for ${testCase.name}`).toHaveLength(0);
  expect(harness.sinkRequests).toHaveLength(0);
  expect(session.getFailure(), `latched for ${testCase.name}`).toBeDefined();
  dispose();
  await session.dispose();
}

async function _assertInvalidUtf8BodyLatches(
  options: Readonly<{
    accounting: Readonly<InputAccounting>;
    dispatcher: Dispatcher;
    send: () => Promise<Response>;
  }>,
): Promise<void> {
  const { session } = await createReadySession();
  const dispose = installChatTransport({
    session,
    accounting: options.accounting,
    dispatcher: options.dispatcher,
    checkModel: () => {
      return true;
    },
  });
  await expectTerminalBlockResponse(options.send(), /body|payload/i);
  expect(session.getFailure()?.code).toBe("chat-invalid-payload");
  dispose();
}

async function _assertDisposedStreamSkipsComplete(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    getCompleteCalls: () => number;
    dispose: ChatTransportCleanup;
  }>,
): Promise<void> {
  const doneGate = createDeferred<void>();
  options.harness.setProviderResponder((_hit, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"open"}}]}\n\n');
    void doneGate.promise
      .then(() => {
        response.end("data: [DONE]\n\n");
      })
      .catch(() => {});
  });
  const openAux = await postDefaultChat();
  const openReader = openAux.body!.getReader();
  await openReader.read();
  options.dispose();
  const completesBeforeDrain = options.getCompleteCalls();
  doneGate.resolve();
  await expect(openReader.read()).rejects.toThrow(/active/i);
  expect(options.getCompleteCalls()).toBe(completesBeforeDrain);
}

async function _assertInvalidUtf8BlobAndRequest(
  options: Readonly<{
    accounting: Readonly<InputAccounting>;
    dispatcher: Dispatcher;
  }>,
): Promise<void> {
  const invalidJsonBytes = new Uint8Array([
    ...new TextEncoder().encode(
      `{"model":"${MAGPIE_MODEL.id}","messages":[{"role":"user","content":"`,
    ),
    0xff,
    0xfe,
    ...new TextEncoder().encode('"}]}'),
  ]);
  await _assertInvalidUtf8BodyLatches({
    ...options,
    send: () => {
      return globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Blob([invalidJsonBytes], { type: "application/json" }),
      });
    },
  });
  await _assertInvalidUtf8BodyLatches({
    ...options,
    send: () => {
      return globalThis.fetch(
        new Request(CHAT_COMPLETIONS_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: invalidJsonBytes,
        }),
      );
    },
  });
}

describe("installChatTransport forbidden requests, UTF-8, and thrown redirects", () => {
  it("rejects forbidden URLs, credentials, queries, hosts, methods, wrong models, bad UTF-8, and drifted ctx baseUrl before any send", async () => {
    const harness = await createTestHarness();
    const cases = [
      ..._buildForbiddenUrlCases(harness.sinkServer.url),
      ..._buildForbiddenBodyCases(harness.sinkServer.url),
    ];
    await cases.reduce<Promise<void>>(async (chain, testCase) => {
      await chain;
      await _assertForbiddenRequestCase({ harness, testCase });
    }, Promise.resolve());
  });

  it("preserves Request.signal with undefined init.signal, enforces fatal UTF-8 on Blob/Request, and skips stale complete()", async () => {
    const harness = await createTestHarness();
    const { session, getCompleteCalls } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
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

    const requestAbort = new AbortController();
    requestAbort.abort(new Error("request signal preserved"));
    const abortedRequest = new Request(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
      signal: requestAbort.signal,
    });
    await expect(
      globalThis.fetch(abortedRequest, { signal: undefined }),
    ).rejects.toThrow(/request signal preserved/);
    expect(providerCalls).toHaveLength(0);
    expect(session.getFailure()).toBeUndefined();

    await _assertDisposedStreamSkipsComplete({
      harness,
      getCompleteCalls,
      dispose,
    });
    await _assertInvalidUtf8BlobAndRequest({ accounting, dispatcher });
  });

  it("does not call session.cancelAttempt() before latching on a thrown redirect error", async () => {
    const harness = await createTestHarness();
    const { session } = await createReadySession();
    globalThis.fetch = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        throw new TypeError("unexpected redirect encountered");
      },
    }).capturingFetch;

    const events: string[] = [];
    const dispose = installChatTransport({
      session: {
        ...session,
        cancelAttempt: () => {
          events.push("cancelAttempt");
          session.cancelAttempt();
        },
        fail: (failure: Parameters<ChildSession["fail"]>[0]) => {
          events.push("fail");
          return session.fail(failure);
        },
      },
      accounting: createTrackedAccounting().accounting,
      dispatcher: createManagedDispatcher(),
      checkModel: () => {
        return true;
      },
    });
    registerCleanup(dispose);

    await expectTerminalBlockResponse(postDefaultChat(), /redirect/i);
    expect(events).toEqual(["fail"]);
    dispose();
  });
});
