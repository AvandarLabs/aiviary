import { afterEach, describe, expect, it } from "vitest";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../../session/session.ts";
import {
  CHAT_COMPLETIONS_URL,
  createTurnCorrelator,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  createControlledSseStream,
  createDeferred,
  createManualTimerClock,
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

describe("installChatTransport auxiliary SSE framing and overlap completion", () => {
  it("rejects post-[DONE] aborts without stalling and completes mid-complete() cancellations cleanly", async () => {
    const harness = await createTestHarness();
    const { session, getCompleteCalls, setCheckHandler } =
      await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    let callCount = 0;
    const cancelReasons: unknown[] = [];
    const { capturingFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        callCount += 1;
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            if (!sent) {
              sent = true;
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              return;
            }
            // Suspend pull indefinitely like an open keep-alive connection.
            return new Promise<void>(() => {});
          },
          cancel: (reason) => {
            cancelReasons.push(reason);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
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

    // Case A: Post-[DONE] suspended keep-alive read must reject on abort.
    const abortA = new AbortController();
    const respA = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
      signal: abortA.signal,
    });
    const readerA = respA.body!.getReader();
    const firstRead = await readerA.read();
    expect(firstRead.done).toBe(false);
    expect(getCompleteCalls()).toBe(1);
    const postDoneRead = readerA.read();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    abortA.abort(new Error("abort after done"));
    const postDoneOutcome = await Promise.race([
      postDoneRead.then(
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
    expect(postDoneOutcome).toMatch(/abort after done/);

    // Case B: Cancel mid-complete() must not throw TypeError into catch.
    cancelReasons.length = 0;
    const completeGate = createDeferred<ReadinessResult>();
    setCheckHandler((request) => {
      return request.phase === "complete"
        ? completeGate.promise
        : healthyReadiness();
    });
    const respB = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    });
    const readerB = respB.body!.getReader();
    const pendingRead = readerB.read();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    await readerB.cancel("cancel-during-complete");
    completeGate.resolve(healthyReadiness());
    const readResult = await pendingRead;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(readResult.done).toBe(true);
    expect(cancelReasons).toEqual(["cancel-during-complete"]);
    expect(callCount).toBe(2);
    expect(session.getSnapshot().isGenerating).toBe(false);

    dispose();
  });

  it("ignores empty chunks across CRLF and bare SSE data lines until a real [DONE] sentinel arrives", async () => {
    const harness = await createTestHarness();
    const { session, getCompleteCalls } = await createReadySession();
    const { accounting } = createTrackedAccounting();
    const dispatcher = createManagedDispatcher();
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode("data: [DONE]\r"),
      new Uint8Array(0),
      encoder.encode("\ndata: extra\r\n\r\n"),
      encoder.encode("data: [DONE]\ndata\n\n"),
      encoder.encode("data: [DONE]\n\n"),
    ];
    let chunkIndex = 0;
    const { capturingFetch } = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            const nextBytes = chunks[chunkIndex];
            chunkIndex += 1;
            if (nextBytes === undefined) {
              controller.close();
              return;
            }
            controller.enqueue(nextBytes);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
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

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload()),
    });
    const reader = response.body!.getReader();
    // First 4 chunks are non-[DONE] events (split CRLF+empty and bare `data`).
    await reader.read();
    await reader.read();
    await reader.read();
    await reader.read();
    expect(getCompleteCalls()).toBe(0);
    // Chunk 5 is the real `data: [DONE]\n\n` sentinel.
    await reader.read();
    expect(getCompleteCalls()).toBe(1);
    await reader.cancel();
    expect(session.getSnapshot().isGenerating).toBe(false);

    dispose();
  });

  it.each([
    ["first-then-second", "first"],
    ["second-then-first", "second"],
  ] as const)(
    "preserves reservation, timer, and fresh post-chat proof between overlapping auxiliary streams (%s)",
    async (_label, order) => {
      const harness = await createTestHarness();
      const fakeClock = createManualTimerClock();
      const checks: Array<{ phase: string; allowRenew?: boolean }> = [];
      const session = createSession({
        owner: createSessionOwner(),
        clock: fakeClock.clock,
        publish: () => {},
        check: (request) => {
          checks.push({ phase: request.phase, allowRenew: request.allowRenew });
          return Promise.resolve(healthyReadiness());
        },
      });
      await session.start();
      const streams = [
        createControlledSseStream(),
        createControlledSseStream(),
      ];
      let streamIndex = 0;
      globalThis.fetch = createCapturingFetch({
        providerPort: harness.providerServer.port,
        overrideProviderCall: () => {
          const chosen = streams[streamIndex]!.stream;
          streamIndex += 1;
          return new Response(chosen, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      }).capturingFetch;
      const dispose = installChatTransport({
        session,
        accounting: createTrackedAccounting().accounting,
        dispatcher: createManagedDispatcher(),
        checkModel: () => {
          return true;
        },
        correlateAttempt: createTurnCorrelator().correlate,
      });
      registerCleanup(dispose);

      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildChatPayload()),
      };
      const [respA, respB] = [
        await globalThis.fetch(CHAT_COMPLETIONS_URL, init),
        await globalThis.fetch(CHAT_COMPLETIONS_URL, init),
      ];
      const ordered =
        order === "first"
          ? [
              { resp: respA, done: streams[0]!.sendDone },
              { resp: respB, done: streams[1]!.sendDone },
            ]
          : [
              { resp: respB, done: streams[1]!.sendDone },
              { resp: respA, done: streams[0]!.sendDone },
            ];
      ordered[0]!.done();
      await ordered[0]!.resp.text();
      expect(session.getSnapshot().isGenerating).toBe(true);
      expect(fakeClock.timerCount()).toBe(0);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: false });

      ordered[1]!.done();
      await ordered[1]!.resp.text();
      expect(session.getSnapshot().isGenerating).toBe(false);
      expect(fakeClock.timerCount()).toBe(1);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: true });
      expect(fakeClock.fireNextTimer()).toBe(true);
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      expect(checks.at(-1)).toEqual({ phase: "idle", allowRenew: true });
      await session.dispose();
    },
  );
});
