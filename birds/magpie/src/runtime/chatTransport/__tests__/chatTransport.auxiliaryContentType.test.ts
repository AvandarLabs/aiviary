import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_COMPLETIONS_URL,
  installChatTransport,
} from "../chatTransport.ts";
import {
  buildChatPayload,
  createDeferred,
  driftFailureReadiness,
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

describe("installChatTransport auxiliary Content-Type and non-streamed EOF", () => {
  it.each([
    ["missing Content-Type", undefined],
    ["wrong text/plain Content-Type", "text/plain"],
    ["wrong application/json Content-Type", "application/json"],
  ] as const)(
    "runs auxiliary [DONE] post-chat proof regardless of %s when stream remains open",
    async (_label, contentType) => {
      const harness = await createTestHarness();
      const { session, getCompleteCalls, setCheckHandler } =
        await createReadySession();
      globalThis.fetch = createCapturingFetch({
        providerPort: harness.providerServer.port,
        overrideProviderCall: () => {
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull: (controller) => {
              if (!sent) {
                sent = true;
                controller.enqueue(
                  new TextEncoder().encode("data: [DONE]\n\n"),
                );
                return;
              }
              return new Promise<void>(() => {});
            },
          });
          return new Response(body, {
            status: 200,
            headers:
              contentType === undefined
                ? undefined
                : { "content-type": contentType },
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
      });
      registerCleanup(dispose);

      const reqInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildChatPayload({ stream: true })),
      };
      const reader = (
        await globalThis.fetch(CHAT_COMPLETIONS_URL, reqInit)
      ).body!.getReader();
      expect((await reader.read()).done).toBe(false);
      expect(getCompleteCalls()).toBe(1);
      await reader.cancel("done");
      expect(session.getSnapshot().isGenerating).toBe(false);

      setCheckHandler((request) => {
        return request.phase === "complete"
          ? driftFailureReadiness()
          : healthyReadiness();
      });
      const drifted = (
        await globalThis.fetch(CHAT_COMPLETIONS_URL, reqInit)
      ).body!.getReader();
      await expect(drifted.read()).rejects.toThrow(/disappeared/i);
      expect(session.getFailure()?.code).toBe("absent-during-session");
      dispose();
    },
  );

  it("defers non-streamed auxiliary completion to EOF even if response claims text/event-stream", async () => {
    const harness = await createTestHarness();
    const { session, getCompleteCalls } = await createReadySession();
    const encoder = new TextEncoder();
    const eofGate = createDeferred<void>();
    let step = 0;
    globalThis.fetch = createCapturingFetch({
      providerPort: harness.providerServer.port,
      overrideProviderCall: () => {
        const body = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            step += 1;
            if (step === 1) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              return;
            }
            await eofGate.promise;
            controller.close();
          },
        });
        return new Response(body, {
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
    });
    registerCleanup(dispose);

    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildChatPayload({ stream: false })),
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(getCompleteCalls()).toBe(0);
    eofGate.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(getCompleteCalls()).toBe(1);
    dispose();
  });
});
