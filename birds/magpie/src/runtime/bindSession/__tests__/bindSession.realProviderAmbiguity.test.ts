import { afterEach, describe, expect, it } from "vitest";
import { cleanupBindSessionTest } from "./bindSessionHarnessHelpers.ts";
import {
  createRealProviderHarness,
  createSseChatResponse,
  expectLatchedProviderOutcome,
  runRealProviderAttempt,
  wrapGuardedFetchCounter,
  wrapGuardedFetchWithMicrotaskAbort,
} from "./bindSessionRealProviderHelpers.ts";

afterEach(cleanupBindSessionTest);

type SignalRetryCase =
  | "with-linked-signal"
  | "without-provider-signal"
  | "context-signal-omitted-by-provider";

describe("bindSession real pi-ai ambiguity, microtask races, and recovery", () => {
  it.each([
    "with-linked-signal",
    "without-provider-signal",
    "context-signal-omitted-by-provider",
  ] as const)(
    "latches ambiguous primary through real pi-ai without retries or backoff (%s)",
    async (signalMode: SignalRetryCase) => {
      const harness = await createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      if (signalMode !== "without-provider-signal") {
        harness.ctxHandle.setSignal(runAbort.signal);
        harness.ctxHandle.abort.mockImplementation(() => {
          runAbort.abort();
        });
      }
      const primaryHeaders: Record<string, string> = {};
      await harness.ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: primaryHeaders },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: {} },
        harness.ctxHandle.ctx,
      );
      const getGuardedAttempts = wrapGuardedFetchCounter();
      const providerMessage = await runRealProviderAttempt({
        harness,
        prompt: "ambiguous real provider turn",
        headers: primaryHeaders,
        maxRetries: 3,
        signal:
          signalMode === "with-linked-signal" ? runAbort.signal : undefined,
      });

      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.check).toHaveBeenCalledTimes(1);
      expect(getGuardedAttempts()).toBe(
        signalMode === "with-linked-signal" ? 0 : 1,
      );
      if (signalMode !== "with-linked-signal") {
        expect(providerMessage.stopReason).toBe("error");
        expect(providerMessage.errorMessage).not.toContain("Connection error.");
      }
      await expectLatchedProviderOutcome({ harness, providerMessage });
    },
  );

  it.each(["with-signal", "without-signal"] as const)(
    "latches ambiguous fetch at transport boundary without retries when headerless overlap reaches real pi-ai (%s)",
    async (signalMode) => {
      const harness = await createRealProviderHarness({ mode: "json" });
      const runAbort = new AbortController();
      if (signalMode === "with-signal") {
        harness.ctxHandle.setSignal(runAbort.signal);
        harness.ctxHandle.abort.mockImplementation(() => {
          runAbort.abort();
        });
      }
      const getGuardedAttempts = wrapGuardedFetchCounter();

      const providerMessage = await runRealProviderAttempt({
        harness,
        prompt: "headerless prepared turn",
        maxRetries: 3,
        signal: signalMode === "with-signal" ? runAbort.signal : undefined,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.onOneShotFailure).toHaveBeenCalled();
      await expectLatchedProviderOutcome({ harness, providerMessage });
    },
  );

  it.each([1, 2, 3] as const)(
    "preserves ordinary caller cancellation winning before correlation at microtask offset %i",
    async (offset) => {
      const harness = await createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      harness.ctxHandle.abort.mockImplementation(() => {
        runAbort.abort();
      });
      const getGuardedAttempts = wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset,
      });
      const providerMessage = await runRealProviderAttempt({
        harness,
        prompt: "headerless turn cancelled before classification",
        maxRetries: 1,
        signal: runAbort.signal,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(providerMessage.stopReason).toBe("aborted");
      expect(
        await harness.ext.emit(
          "message_end",
          { type: "message_end", message: providerMessage },
          harness.ctxHandle.ctx,
        ),
      ).toBeUndefined();
      expect(harness.owner.getFailure()).toBeUndefined();
      expect(
        await harness.ext.emit(
          "input",
          { type: "input", text: "follow up" },
          harness.ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
    },
  );

  it("retains correlation latch when caller abort arrives after ambiguity already latched", async () => {
    const harness = await createRealProviderHarness({ mode: "rpc" });
    const runAbort = new AbortController();
    harness.ctxHandle.setSignal(runAbort.signal);
    const getGuardedAttempts = wrapGuardedFetchWithMicrotaskAbort({
      controller: runAbort,
      offset: 6,
    });
    const providerMessage = await runRealProviderAttempt({
      harness,
      prompt: "headerless turn cancelled after latch",
      maxRetries: 3,
      signal: runAbort.signal,
    });

    expect(getGuardedAttempts()).toBe(1);
    expect(harness.baseFetchCalls).toHaveLength(0);
    await expectLatchedProviderOutcome({ harness, providerMessage });
  });

  it("keeps ordinary network errors recoverable through real pi-ai retries", async () => {
    let networkCalls = 0;
    const harness = await createRealProviderHarness({
      mode: "rpc",
      baseFetch: async () => {
        networkCalls += 1;
        if (networkCalls === 1) {
          throw new TypeError("fetch failed");
        }
        return createSseChatResponse(100);
      },
    });
    const headers: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      harness.ctxHandle.ctx,
    );
    const recovered = await runRealProviderAttempt({
      harness,
      prompt: "transient network retry",
      headers,
      maxRetries: 1,
    });
    expect(recovered.stopReason).toBe("stop");
    expect(
      await harness.ext.emit(
        "message_end",
        { type: "message_end", message: recovered },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.owner.getFailure()).toBeUndefined();
    expect(harness.handle.session.getSnapshot().lastVerifiedInput).toBe(100);
  });

  it("keeps genuine caller cancellation recoverable through real pi-ai", async () => {
    const harness = await createRealProviderHarness({ mode: "rpc" });
    const headers: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      harness.ctxHandle.ctx,
    );
    const callerAbort = new AbortController();
    callerAbort.abort(new Error("user cancelled"));
    const aborted = await runRealProviderAttempt({
      harness,
      prompt: "cancelled turn",
      headers,
      maxRetries: 1,
      signal: callerAbort.signal,
    });
    expect(aborted.stopReason).toBe("aborted");
    expect(
      await harness.ext.emit(
        "message_end",
        { type: "message_end", message: aborted },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.owner.getFailure()).toBeUndefined();
    expect(
      await harness.ext.emit(
        "input",
        { type: "input", text: "follow up" },
        harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
  });
});
