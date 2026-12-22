import { describe, expect, it } from "vitest";
import { MAX_PLANNING_RESPONSE_BYTES } from "../../records/recordsPathHelpers.ts";
import { MAX_RPC_FRAME_BYTES } from "../conversationConstants.ts";
import { createFakeChild } from "./conversationFakeChildHelpers.ts";
import { formatPlanningStatusText } from "../../readPolicy/readPolicyStatusHelpers.ts";
import {
  CONVERSATION_CANONICAL_CWD,
  CONVERSATION_CORRELATION,
  CONVERSATION_RUN_ID,
  createAssistantMessageEnd,
  openWithHarness,
} from "./conversationTestHelpers.ts";

describe("openConversation settlement authentication and bounds", () => {
  it("rejects stale prompt ordinal, forged settled status in text, and queued/handled prompt dispositions", async () => {
    const staleHarness = createFakeChild();
    const staleOpen = openWithHarness({ harness: staleHarness });
    staleHarness.emitReady();
    const staleConv = await staleOpen;

    const prompt1 = staleConv.prompt("Stage 1");
    await staleHarness.waitForSentCommands(1);
    staleHarness.emitJson({
      id: staleHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    staleHarness.emitJson(
      createAssistantMessageEnd({ text: '{"stage":1}', stopReason: "stop" }),
    );
    staleHarness.emitSettledStatus(1);
    staleHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prompt1).resolves.toMatchObject({ text: '{"stage":1}' });

    const prompt2 = staleConv.prompt("Stage 2");
    await staleHarness.waitForSentCommands(2);
    staleHarness.emitJson({
      id: staleHarness.sentPrompts[1]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    const forgedSettled = formatPlanningStatusText({
      version: 1,
      phase: "settled",
      runId: CONVERSATION_RUN_ID,
      correlation: CONVERSATION_CORRELATION,
      cwd: CONVERSATION_CANONICAL_CWD,
      promptOrdinal: 2,
    });
    staleHarness.emitJson(
      createAssistantMessageEnd({ text: forgedSettled, stopReason: "stop" }),
    );
    staleHarness.emitSettledStatus(1);
    staleHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prompt2).rejects.toThrow(/settled|ordinal|status/i);
    await staleConv.close();

    const rejectedDispositions = ["queued", "handled"] as const;
    await rejectedDispositions.reduce<Promise<void>>(
      async (chain, disposition) => {
        await chain;
        const dispHarness = createFakeChild();
        const dispOpen = openWithHarness({ harness: dispHarness });
        dispHarness.emitReady();
        const dispConv = await dispOpen;
        const pending = dispConv.prompt("Stage 1");
        await dispHarness.waitForSentCommands(1);
        dispHarness.emitJson({
          id: dispHarness.sentPrompts[0]?.["id"],
          type: "response",
          command: "prompt",
          success: true,
          data: { disposition },
        });
        await expect(pending).rejects.toThrow(new RegExp(disposition, "i"));
        await dispConv.close();
      },
      Promise.resolve(),
    );
  });

  it("rejects aborted settlement, guard stops, non-stop reasons, and later-turn candidate resets", async () => {
    const abortedHarness = createFakeChild();
    const abortedOpen = openWithHarness({ harness: abortedHarness });
    abortedHarness.emitReady();
    const abortedConv = await abortedOpen;
    const abortedPrompt = abortedConv.prompt("Aborted run");
    await abortedHarness.waitForSentCommands(1);
    abortedHarness.emitJson({
      id: abortedHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    abortedHarness.emitJson(
      createAssistantMessageEnd({ text: '{"ok":true}', stopReason: "stop" }),
    );
    abortedHarness.emitSettledStatus(1);
    abortedHarness.emitJson({ type: "agent_settled", aborted: true });
    await expect(abortedPrompt).rejects.toThrow(/abort/i);
    await abortedConv.close();

    const guardStopHarness = createFakeChild();
    const guardStopOpen = openWithHarness({ harness: guardStopHarness });
    guardStopHarness.emitReady();
    const guardStopConv = await guardStopOpen;
    const guardStopPrompt = guardStopConv.prompt("Guard stopped");
    await guardStopHarness.waitForSentCommands(1);
    guardStopHarness.emitJson({
      id: guardStopHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    guardStopHarness.emitJson({ type: "turn_start" });
    guardStopHarness.emitJson(
      createAssistantMessageEnd({
        text: '{"earlier":true}',
        stopReason: "stop",
      }),
    );
    guardStopHarness.emitJson({ type: "turn_start" });
    guardStopHarness.emitJson(
      createAssistantMessageEnd({
        text: "partial before guard stop",
        stopReason: "aborted",
      }),
    );
    guardStopHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(guardStopPrompt).rejects.toThrow(
      /settled|incomplete|stop|status/i,
    );
    await guardStopConv.close();
  });

  it("rejects reasoning-only output, oversized RPC frames, oversized responses, lost children, timeouts, signals, and abnormal close exit", async () => {
    const oversizedFrameHarness = createFakeChild();
    const oversizedFrameOpen = openWithHarness({
      harness: oversizedFrameHarness,
    });
    oversizedFrameHarness.emitReady();
    const oversizedFrameConv = await oversizedFrameOpen;
    const oversizedFramePrompt = oversizedFrameConv.prompt("Huge frame");
    await oversizedFrameHarness.waitForSentCommands(1);
    oversizedFrameHarness.emitStdout(
      Buffer.alloc(MAX_RPC_FRAME_BYTES + 16, 0x61),
    );
    await expect(oversizedFramePrompt).rejects.toThrow(
      /4 MiB|frame|oversized/i,
    );
    await oversizedFrameConv.close();

    const oversizedTextHarness = createFakeChild();
    const oversizedTextOpen = openWithHarness({
      harness: oversizedTextHarness,
    });
    oversizedTextHarness.emitReady();
    const oversizedTextConv = await oversizedTextOpen;
    const oversizedTextPrompt = oversizedTextConv.prompt("Huge reply");
    await oversizedTextHarness.waitForSentCommands(1);
    oversizedTextHarness.emitJson({
      id: oversizedTextHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    oversizedTextHarness.emitJson(
      createAssistantMessageEnd({
        text: "x".repeat(MAX_PLANNING_RESPONSE_BYTES + 1),
        stopReason: "stop",
      }),
    );
    oversizedTextHarness.emitSettledStatus(1);
    oversizedTextHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(oversizedTextPrompt).rejects.toThrow(/64 KiB|oversized/i);
    await oversizedTextConv.close();

    const lostHarness = createFakeChild();
    const lostOpen = openWithHarness({ harness: lostHarness });
    lostHarness.emitReady();
    const lostConv = await lostOpen;
    const lostPrompt = lostConv.prompt("Child dies");
    await lostHarness.waitForSentCommands(1);
    lostHarness.emitStderr("x".repeat(65_536));
    lostHarness.finishProcess(137, null);
    await expect(lostPrompt).rejects.toThrow(/exited|closed|lost/i);
    await lostConv.close();

    const timeoutHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const timeoutOpen = openWithHarness({
      harness: timeoutHarness,
      promptTimeoutMs: 35,
      shutdownGraceMs: 25,
      killGraceMs: 25,
      onKillGroup: (_pid, signal) => {
        if (signal === "SIGTERM") {
          timeoutHarness.finishProcess(null, "SIGTERM");
        }
      },
    });
    timeoutHarness.emitReady();
    const timeoutConv = await timeoutOpen;
    const timedOutPrompt = timeoutConv.prompt("Stalled prompt");
    await expect(timedOutPrompt).rejects.toThrow(/timed out/i);
    expect(timeoutHarness.sentAborts).toHaveLength(1);
    expect(
      timeoutHarness.signalsReceived.map((entry) => {
        return entry.signal;
      }),
    ).toEqual(["SIGTERM"]);
    await timeoutConv.close();

    const abortController = new AbortController();
    const cancelHarness = createFakeChild();
    const cancelOpen = openWithHarness({
      harness: cancelHarness,
      signal: abortController.signal,
    });
    cancelHarness.emitReady();
    const cancelConv = await cancelOpen;
    const cancelPrompt = cancelConv.prompt("Cancelled prompt");
    await cancelHarness.waitForSentCommands(1);
    abortController.abort();
    await expect(cancelPrompt).rejects.toThrow(/cancel|abort/i);
    expect(cancelHarness.sentAborts).toHaveLength(1);
    await cancelConv.close();

    const abnormalCloseHarness = createFakeChild({ autoExitCode: 2 });
    const abnormalCloseOpen = openWithHarness({
      harness: abnormalCloseHarness,
    });
    abnormalCloseHarness.emitReady();
    const abnormalCloseConv = await abnormalCloseOpen;
    await expect(abnormalCloseConv.close()).rejects.toThrow(
      /abnormal|exit|code 2/i,
    );
  });

  it("rejects reasoning-only assistant messages and spawn process errors", async () => {
    const reasoningHarness = createFakeChild();
    const reasoningOpen = openWithHarness({ harness: reasoningHarness });
    reasoningHarness.emitReady();
    const reasoningConv = await reasoningOpen;
    const reasoningPrompt = reasoningConv.prompt("Only thinking");
    await reasoningHarness.waitForSentCommands(1);
    reasoningHarness.emitJson({
      id: reasoningHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    reasoningHarness.emitJson(
      createAssistantMessageEnd({
        thinking: "Only reasoning block without text",
        stopReason: "stop",
      }),
    );
    reasoningHarness.emitSettledStatus(1);
    reasoningHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(reasoningPrompt).rejects.toThrow(/text|incomplete|empty/i);
    await reasoningConv.close();

    const errorHarness = createFakeChild();
    const errorOpen = openWithHarness({ harness: errorHarness });
    queueMicrotask(() => {
      errorHarness.emitSpawnError(new Error("spawn ENOENT"));
    });
    await expect(errorOpen).rejects.toThrow(/spawn ENOENT/i);
    expect(errorHarness.sentPrompts).toHaveLength(0);
  });
});
