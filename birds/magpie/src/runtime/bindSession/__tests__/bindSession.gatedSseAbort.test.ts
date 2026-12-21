import { afterEach, describe, expect, it } from "vitest";
import {
  buildFinishSseChunk,
  buildUsageSseChunk,
  expectBlockedGatedFinishOutcome,
  runGatedFinishScenario,
} from "./bindSessionGatedSseHelpers.ts";
import { cleanupBindSessionTest } from "./bindSessionHarnessHelpers.ts";
import { expectFollowUpTurnSucceeds } from "./bindSessionRealProviderHelpers.ts";

afterEach(cleanupBindSessionTest);

describe("bindSession gated SSE finish-vs-usage abort handling", () => {
  it.each(["omitted", "linked"] as const)(
    "aborts cleanly without latching input-unverified on reason-free abort between finish and usage frames (%s signal)",
    async (signalMode) => {
      const result = await runGatedFinishScenario({
        finishChunk: buildFinishSseChunk({
          delta: { content: "partial reply" },
          finishReason: "stop",
        }),
        usageChunk: buildUsageSseChunk(100),
        prompt: "abort between finish and usage",
        signalMode,
        shouldAbortOnChunk: true,
      });

      expect(result.deliveredChunks).toBe(1);
      expect(result.harness.baseFetchCalls).toHaveLength(1);
      expect(result.providerMessage.stopReason).toBe(
        signalMode === "linked" ? "aborted" : "stop",
      );
      expect(result.finalAssistant.stopReason).toBe("aborted");
      if (signalMode === "omitted") {
        expect(result.finalAssistant.content).toEqual([]);
      }
      expect(result.harness.owner.getFailure()).toBeUndefined();
      expect(result.harness.reportError).not.toHaveBeenCalled();
      expect(result.harness.handle.session.getSnapshot().isGenerating).toBe(
        false,
      );
      expect(
        result.harness.handle.session.getSnapshot().lastVerifiedInput,
      ).toBeUndefined();
      await expectFollowUpTurnSucceeds(result.harness);
    },
  );

  it("strips executable tool calls when reason-free abort cuts off usage after a tool_calls finish frame", async () => {
    const result = await runGatedFinishScenario({
      finishChunk: buildFinishSseChunk({
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_abort_1",
              type: "function",
              function: { name: "write", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
        finishReason: "tool_calls",
      }),
      usageChunk: buildUsageSseChunk(100),
      prompt: "abort tool call before usage",
      shouldAbortOnChunk: true,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.harness.baseFetchCalls).toHaveLength(1);
    expect(result.providerMessage.stopReason).toBe("toolUse");
    expect(result.finalAssistant.stopReason).toBe("aborted");
    expect(result.finalAssistant.content).toEqual([]);
    expect(result.harness.owner.getFailure()).toBeUndefined();
    expect(
      result.harness.handle.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await expectFollowUpTurnSucceeds(result.harness);
  });

  it("preserves a previously latched failure even when reason-free abort cuts off usage after a finish frame", async () => {
    const result = await runGatedFinishScenario({
      finishChunk: buildFinishSseChunk({
        model: "rogue-model-99",
        delta: { content: "rogue output" },
        finishReason: "stop",
      }),
      usageChunk: buildUsageSseChunk(100),
      prompt: "latched wire mismatch then abort",
      shouldLinkContextAbort: true,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.runAbort.signal.aborted).toBe(true);
    expect(result.providerMessage.stopReason).toBe("stop");
    await expectBlockedGatedFinishOutcome({
      harness: result.harness,
      finalAssistant: result.finalAssistant,
      expectedCode: "wire-model-mismatch",
    });
  });

  it("still latches input-unverified when an uncanceled stream omits the usage frame", async () => {
    const result = await runGatedFinishScenario({
      finishChunk: buildFinishSseChunk({
        delta: { content: "missing usage reply" },
        finishReason: "stop",
      }),
      usageChunk: undefined,
      prompt: "uncanceled missing usage control",
      aborted: false,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.harness.baseFetchCalls).toHaveLength(1);
    expect(result.providerMessage.stopReason).toBe("stop");
    expect(result.harness.reportError).toHaveBeenCalledTimes(1);
    await expectBlockedGatedFinishOutcome({
      harness: result.harness,
      finalAssistant: result.finalAssistant,
      expectedCode: "input-unverified",
    });
  });
});
