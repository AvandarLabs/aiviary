import { afterEach, describe, expect, it } from "vitest";
import type { InputAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { ChildSession } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  driftFailureReadiness,
  healthyReadiness,
  writeSseResponse,
} from "./chatTransportClockHelpers.ts";
import {
  createCapturingFetch,
  expectTerminalBlockResponse,
  postDefaultChat,
} from "./chatTransportFetchHelpers.ts";
import type {
  HarnessSession,
  RecordedProviderCall,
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

async function _assertAuxiliaryEofAndCancel(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    session: Readonly<ChildSession>;
    getCompleteCalls: () => number;
    getBeginCalls: () => number;
    getResetCalls: () => number;
    compactionBody: string;
  }>,
): Promise<void> {
  const { harness, session, compactionBody } = options;
  const completesBefore = options.getCompleteCalls();
  const beginsBefore = options.getBeginCalls();
  const resetsBefore = options.getResetCalls();
  const auxResponse = await postDefaultChat(globalThis.fetch, compactionBody);
  expect(auxResponse.status).toBe(200);
  expect(session.getSnapshot().isGenerating).toBe(true);
  const auxText = await auxResponse.text();
  expect(auxText).toContain('"content":"OK"');
  expect(auxText).toContain("data: [DONE]");
  expect(session.getSnapshot().isGenerating).toBe(false);
  expect(options.getCompleteCalls()).toBe(completesBefore + 1);
  expect(options.getBeginCalls()).toBe(beginsBefore);
  expect(options.getResetCalls()).toBe(resetsBefore);
  expect(session.getSnapshot().lastVerifiedInput).toBe(1234);

  harness.setProviderResponder((_hit, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  const cancelledResponse = await postDefaultChat(
    globalThis.fetch,
    compactionBody,
  );
  expect(session.getSnapshot().isGenerating).toBe(true);
  await cancelledResponse.body?.cancel("stop-compaction");
  expect(session.getSnapshot().isGenerating).toBe(false);
  expect(session.getFailure()).toBeUndefined();
}

async function _assertAuxiliaryAbortAndError(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    session: Readonly<ChildSession>;
    getCompleteCalls: () => number;
    compactionBody: string;
  }>,
): Promise<void> {
  const { harness, session, compactionBody } = options;
  const completesBeforeAbort = options.getCompleteCalls();
  const abortController = new AbortController();
  const abortedResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: compactionBody,
    signal: abortController.signal,
  });
  expect(session.getSnapshot().isGenerating).toBe(true);
  const abortedRead = abortedResponse.text();
  abortController.abort(new Error("caller aborted compaction"));
  await expect(abortedRead).rejects.toThrow(/caller aborted compaction/);
  expect(session.getSnapshot().isGenerating).toBe(false);
  expect(options.getCompleteCalls()).toBe(completesBeforeAbort);
  expect(session.getFailure()).toBeUndefined();

  harness.setProviderResponder((_hit, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"cut"}}]}\n\n');
    setTimeout(() => {
      response.destroy(new Error("socket dropped"));
    }, 10);
  });
  const erroredResponse = await postDefaultChat(
    globalThis.fetch,
    compactionBody,
  );
  await expect(erroredResponse.text()).rejects.toThrow();
  expect(session.getSnapshot().isGenerating).toBe(false);
  expect(session.getFailure()).toBeUndefined();
}

async function _assertAuxiliary503Recovery(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    session: Readonly<ChildSession>;
    compactionBody: string;
  }>,
): Promise<void> {
  const { harness, session, compactionBody } = options;
  let auxAttempt = 0;
  harness.setProviderResponder((_hit, response) => {
    auxAttempt += 1;
    if (auxAttempt === 1) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end('{"error":"retry"}');
      return;
    }
    writeSseResponse({ response, content: "Recovered", promptTokens: 20 });
  });
  const aux503 = await postDefaultChat(globalThis.fetch, compactionBody);
  expect(aux503.status).toBe(503);
  expect(session.getSnapshot().isGenerating).toBe(false);
  await aux503.text();
  const auxRecovered = await postDefaultChat(globalThis.fetch, compactionBody);
  expect(await auxRecovered.text()).toContain('"content":"Recovered"');
  expect(session.getSnapshot().isGenerating).toBe(false);
}

async function _assertFreshNormalTurnAfterCompaction(
  options: Readonly<{
    harness: Readonly<TestHarness>;
    session: Readonly<ChildSession>;
    accounting: Readonly<InputAccounting>;
  }>,
): Promise<void> {
  const { harness, session, accounting } = options;
  harness.setProviderResponder((_hit, response) => {
    writeSseResponse({ response, content: "Fresh", promptTokens: 20 });
  });
  const nextPayload = buildChatPayload({
    messages: [{ role: "user", content: "Fresh turn after compaction." }],
  });
  const nextEstimate = accounting.begin(nextPayload);
  expect(session.reserveAttempt()).toBe(true);
  const nextResp = await postDefaultChat(
    globalThis.fetch,
    JSON.stringify(nextPayload),
  );
  expect(await nextResp.text()).toContain('"content":"Fresh"');
  accounting.observe({ usage: { prompt_tokens: nextEstimate } });
  const nextVerdict = accounting.finish({
    input: nextEstimate,
    cacheRead: 0,
    cacheWrite: 0,
  });
  expect(nextVerdict.kind).toBe("verified");
  expect(nextVerdict.estimate).toBe(nextEstimate);
  await session.complete({ verifiedInput: nextEstimate });
}

async function _assertAuxiliaryPostCheckLatch(
  options: Readonly<{
    session: Readonly<ChildSession>;
    setCheckHandler: HarnessSession["setCheckHandler"];
    providerCalls: readonly RecordedProviderCall[];
    compactionBody: string;
  }>,
): Promise<void> {
  options.setCheckHandler((request) => {
    return request.phase === "complete"
      ? driftFailureReadiness()
      : healthyReadiness();
  });
  const failingPostCheck = await postDefaultChat(
    globalThis.fetch,
    options.compactionBody,
  );
  await expect(failingPostCheck.text()).rejects.toThrow(/disappeared/i);
  expect(options.session.getFailure()).toBeDefined();
  const callsAfterLatch = options.providerCalls.length;
  await expectTerminalBlockResponse(
    postDefaultChat(globalThis.fetch, options.compactionBody),
    /disappeared/i,
  );
  expect(options.providerCalls).toHaveLength(callsAfterLatch);
}

describe("installChatTransport auxiliary compaction and SSE [DONE] streams", () => {
  it("guards auxiliary compaction streams across EOF, cancel, abort, error, 503 retry, and latch without reusing normal counts", async () => {
    const harness = await createTestHarness();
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

    expect(ready.session.reserveAttempt()).toBe(true);
    expect((await ready.session.complete({ verifiedInput: 1234 })).ok).toBe(
      true,
    );
    const compactionBody = JSON.stringify(
      buildChatPayload({
        messages: [{ role: "user", content: "Summarize conversation." }],
      }),
    );
    const ctx = { harness, ...ready, ...tracked, compactionBody };
    await _assertAuxiliaryEofAndCancel(ctx);
    await _assertAuxiliaryAbortAndError(ctx);
    await _assertAuxiliary503Recovery(ctx);
    await _assertFreshNormalTurnAfterCompaction(ctx);
    await _assertAuxiliaryPostCheckLatch({ ...ctx, providerCalls });
    dispose();
  });

  it("completes auxiliary SSE streams on data: [DONE] before early reader.cancel() and surfaces drift failures", async () => {
    const harness = await createTestHarness();
    const { session, getCompleteCalls, setCheckHandler } =
      await createReadySession();
    const { accounting, getBeginCalls, getResetCalls } =
      createTrackedAccounting();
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

    const compactionBody = JSON.stringify(
      buildChatPayload({
        messages: [{ role: "user", content: "Summarize with SSE [DONE]." }],
      }),
    );

    // Split [DONE] across TCP writes and keep response open like keep-alive.
    // Mirror openai@7.59.0: break on data: [DONE] and cancel() before EOF.
    let releaseContentWithLiteralDone!: () => void;
    const literalDoneDelivered = new Promise<void>((resolve) => {
      releaseContentWithLiteralDone = resolve;
    });
    harness.setProviderResponder((_hit, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
      });
      response.write(
        'data: {"choices":[{"delta":{"content":"literal data: [DONE]"}}]}\n\n',
      );
      void literalDoneDelivered
        .then(() => {
          response.write("data: [DO");
          setTimeout(() => {
            response.write("NE]\n\n");
          }, 5);
        })
        .catch(() => {});
    });

    const completesBefore = getCompleteCalls();
    const sseResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody,
    });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk contains "data: [DONE]" inside JSON content, not a sentinel.
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(decoder.decode(firstChunk.value, { stream: true })).toContain(
      "literal data: [DONE]",
    );
    expect(getCompleteCalls()).toBe(completesBefore);
    expect(session.getSnapshot().isGenerating).toBe(true);

    // Now deliver split real sentinel `data: [DONE]\n\n`, then cancel pre-EOF.
    releaseContentWithLiteralDone();
    let seenText = "";
    const readUntilDone = async (): Promise<void> => {
      const nextChunk = await reader.read();
      if (nextChunk.done) {
        return;
      }
      seenText += decoder.decode(nextChunk.value, { stream: true });
      if (seenText.includes("data: [DONE]\n\n")) {
        await reader.cancel("openai-done-sentinel");
        return;
      }
      await readUntilDone();
    };
    await readUntilDone();

    expect(seenText).toContain("data: [DONE]\n\n");
    expect(getCompleteCalls()).toBe(completesBefore + 1);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(getBeginCalls()).toBe(0);
    expect(getResetCalls()).toBe(0);

    // Post-check failure at [DONE] must reject BEFORE delivering [DONE].
    harness.setProviderResponder((_hit, response) => {
      writeSseResponse({ response, content: "Drifted summary" });
    });
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? driftFailureReadiness()
        : healthyReadiness();
    });
    const driftingResponse = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody,
    });
    const driftingReader = driftingResponse.body!.getReader();
    let sawDoneBeforeError = false;
    let driftError: unknown;
    try {
      const drain = async (): Promise<void> => {
        const step = await driftingReader.read();
        if (step.done) {
          return;
        }
        const chunkText = new TextDecoder().decode(step.value);
        if (chunkText.includes("data: [DONE]")) {
          sawDoneBeforeError = true;
          await driftingReader.cancel("sdk-received-done");
          return;
        }
        await drain();
      };
      await drain();
    } catch (error: unknown) {
      driftError = error;
    }
    expect(sawDoneBeforeError).toBe(false);
    expect(driftError).toBeInstanceOf(Error);
    expect((driftError as Error).message).toMatch(/disappeared/i);
    expect(session.getFailure()).toBeDefined();

    dispose();
  });
});
