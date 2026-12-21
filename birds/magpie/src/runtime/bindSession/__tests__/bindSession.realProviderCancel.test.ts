import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import type { BoundExtensionHandle } from "../bindSession.ts";
import type { RealProviderHarness } from "./bindSessionFixture.types.ts";
import { cleanupBindSessionTest } from "./bindSessionHarnessHelpers.ts";
import {
  bindReplacementSession,
  createRealProviderCallbacks,
  createRealProviderHarness,
  emitMessageEndAndReadFinal,
  runRealProviderAttempt,
  wrapGuardedFetchCounter,
  wrapGuardedFetchWithMicrotaskAbort,
} from "./bindSessionRealProviderHelpers.ts";
import {
  expectTerminalBlockResponse,
  postSimpleChat,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _emitDuplicatePendingHeaders(
  harness: Readonly<RealProviderHarness>,
): Promise<Record<string, string>> {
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
  return primaryHeaders;
}

async function _runCapturedReloadAmbiguity(
  mode: "detached-after-reload" | "rebound-after-reload",
) {
  const harness = await createRealProviderHarness({ mode: "rpc" });
  const primaryHeaders = await _emitDuplicatePendingHeaders(harness);
  const getGuardedAttempts = wrapGuardedFetchCounter();
  let replacementHandle: BoundExtensionHandle | undefined;
  const callbacks = createRealProviderCallbacks(harness);
  const providerMessage = await harness.modelRuntime.completeSimple(
    harness.model,
    {
      messages: [
        {
          role: "user",
          content: "captured guard after reload",
          timestamp: FIXED_NOW_MS,
        },
      ],
    },
    {
      apiKey: MAGPIE_MODEL.apiKey,
      headers: { ...primaryHeaders },
      maxRetries: 3,
      ...callbacks,
      onPayload: async (payload: unknown) => {
        await callbacks.onPayload(payload);
        await harness.ext.emit(
          "session_shutdown",
          { type: "session_shutdown", reason: "reload" },
          harness.ctxHandle.ctx,
        );
        if (mode === "rebound-after-reload") {
          replacementHandle = bindReplacementSession(harness);
        }
        return undefined;
      },
    },
  );
  return { harness, providerMessage, getGuardedAttempts, replacementHandle };
}

describe("bindSession real pi-ai reload guards and run cancellation", () => {
  it.each(["detached-after-reload", "rebound-after-reload"] as const)(
    "returns terminal 403 without retries when a captured OpenAI client enters its pre-reload guard (%s)",
    async (mode) => {
      const {
        harness,
        providerMessage,
        getGuardedAttempts,
        replacementHandle,
      } = await _runCapturedReloadAmbiguity(mode);

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(providerMessage.stopReason).toBe("error");
      expect(providerMessage.errorMessage).not.toContain("Connection error.");
      expect(harness.owner.getFailure()?.code).toBe(
        "chat-correlation-ambiguous",
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);

      if (mode === "detached-after-reload") {
        await expectTerminalBlockResponse(
          postSimpleChat("detached gate after reload"),
          /ambiguous/i,
        );
      } else {
        expect(replacementHandle?.session.isCurrent()).toBe(true);
      }
      expect(harness.baseFetchCalls).toHaveLength(0);
    },
  );

  it.each([
    { signalMode: "linked" as const, headerMode: "tagged" as const },
    { signalMode: "linked" as const, headerMode: "headerless" as const },
    { signalMode: "omitted" as const, headerMode: "tagged" as const },
    { signalMode: "omitted" as const, headerMode: "headerless" as const },
  ])(
    "aborts a canceled run cleanly without downstream sends, retries, or latch ($signalMode, $headerMode)",
    async ({ signalMode, headerMode }) => {
      const harness = await createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      let headers: Record<string, string> | undefined;
      if (headerMode === "tagged") {
        headers = {};
        await harness.ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers },
          harness.ctxHandle.ctx,
        );
      }
      const getGuardedAttempts = wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset: 0,
      });
      const providerMessage = await runRealProviderAttempt({
        harness,
        prompt: "canceled at fetch entry",
        headers,
        maxRetries: 3,
        signal: signalMode === "linked" ? runAbort.signal : undefined,
      });
      const finalAssistant = await emitMessageEndAndReadFinal({
        harness,
        providerMessage,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.check).toHaveBeenCalledTimes(1);
      expect(finalAssistant.stopReason).toBe("aborted");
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

  it.each(["tagged", "headerless"] as const)(
    "aborts an omitted-signal run canceled during validation without retries or latch (%s)",
    async (headerMode) => {
      const harness = await createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      let headers: Record<string, string> | undefined;
      if (headerMode === "tagged") {
        headers = {};
        await harness.ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers },
          harness.ctxHandle.ctx,
        );
      }
      const getGuardedAttempts = wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset: 2,
      });
      const providerMessage = await runRealProviderAttempt({
        harness,
        prompt: "canceled mid-validation with omitted signal",
        headers,
        maxRetries: 3,
      });
      const finalAssistant = await emitMessageEndAndReadFinal({
        harness,
        providerMessage,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(finalAssistant.stopReason).toBe("aborted");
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
});
