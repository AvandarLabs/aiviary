import { describe, expect, it } from "vitest";
import { createFakeChild } from "./createFakeChild.ts";
import {
  createAssistantMessageEnd,
  openWithHarness,
} from "./conversationTestHelpers.ts";

describe("openConversation fault handling and startup stderr", () => {
  it("rejects duplicate ready status, interactive dialogs, invalid JSON/UTF-8, concurrent prompts, idle crashes, and hung close escalation", async () => {
    const dupReadyHarness = createFakeChild();
    const dupReadyOpen = openWithHarness({ harness: dupReadyHarness });
    dupReadyHarness.emitReady();
    const dupReadyConv = await dupReadyOpen;
    dupReadyHarness.emitReady();
    await expect(dupReadyConv.prompt("After replacement")).rejects.toThrow(
      /duplicate|ready/i,
    );
    await expect(dupReadyConv.close()).rejects.toThrow(/duplicate|ready/i);

    const dialogHarness = createFakeChild();
    const dialogOpen = openWithHarness({ harness: dialogHarness });
    dialogHarness.emitReady();
    const dialogConv = await dialogOpen;
    const dialogPrompt = dialogConv.prompt("Must fail on confirm");
    await dialogHarness.waitForSentCommands(1);
    dialogHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-confirm",
      method: "confirm",
      title: "Confirm",
      message: "Unexpected prompt",
    });
    await expect(dialogPrompt).rejects.toThrow(/interactive|confirm/i);
    await dialogConv.close();

    const badJsonHarness = createFakeChild();
    const badJsonOpen = openWithHarness({ harness: badJsonHarness });
    badJsonHarness.emitStdout("{malformed json\n");
    await expect(badJsonOpen).rejects.toThrow(/malformed JSON|UTF-8/i);
    expect(badJsonHarness.sentPrompts).toHaveLength(0);

    const badUtf8Harness = createFakeChild();
    const badUtf8Open = openWithHarness({ harness: badUtf8Harness });
    badUtf8Harness.emitStdout(Buffer.from([0xff, 0xfe, 0x0a]));
    await expect(badUtf8Open).rejects.toThrow(/UTF-8|malformed JSON/i);
    expect(badUtf8Harness.sentPrompts).toHaveLength(0);

    const serialHarness = createFakeChild();
    const serialOpen = openWithHarness({ harness: serialHarness });
    serialHarness.emitReady();
    const serialConv = await serialOpen;
    const first = serialConv.prompt("First prompt");
    await expect(serialConv.prompt("Overlapping prompt")).rejects.toThrow(
      /one active prompt/i,
    );
    await serialHarness.waitForSentCommands(1);
    serialHarness.emitJson({
      id: serialHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    serialHarness.emitJson(
      createAssistantMessageEnd({ text: '{"ok":1}', stopReason: "stop" }),
    );
    serialHarness.emitSettledStatus(1);
    serialHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(first).resolves.toMatchObject({ text: '{"ok":1}' });
    await serialConv.close();

    const idleCrashHarness = createFakeChild();
    const idleCrashOpen = openWithHarness({ harness: idleCrashHarness });
    idleCrashHarness.emitReady();
    const idleCrashConv = await idleCrashOpen;
    idleCrashHarness.finishProcess(1, null);
    await new Promise((resolveTick) => {
      setTimeout(resolveTick, 10);
    });
    await expect(idleCrashConv.close()).rejects.toThrow(/exited|closed/i);

    const hungCloseHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const hungCloseOpen = openWithHarness({
      harness: hungCloseHarness,
      shutdownGraceMs: 20,
      killGraceMs: 20,
      onKillGroup: (_pid, signal) => {
        if (signal === "SIGKILL") {
          hungCloseHarness.finishProcess(null, "SIGKILL");
        }
      },
    });
    hungCloseHarness.emitReady();
    const hungCloseConv = await hungCloseOpen;
    await expect(hungCloseConv.close()).rejects.toThrow(/abnormal|SIGKILL/i);
    expect(
      hungCloseHarness.signalsReceived.map((entry) => {
        return entry.signal;
      }),
    ).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reaps child before prompt rejects on idle failure, handles stdout/stderr errors, and resets candidates on tool_execution_start or premature settled", async () => {
    const idleAbortController = new AbortController();
    const slowHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const slowOpen = openWithHarness({
      harness: slowHarness,
      signal: idleAbortController.signal,
      shutdownGraceMs: 25,
      killGraceMs: 25,
      onKillGroup: (_pid, signal) => {
        if (signal === "SIGTERM") {
          slowHarness.finishProcess(null, "SIGTERM");
        }
      },
    });
    slowHarness.emitReady();
    const slowConv = await slowOpen;
    idleAbortController.abort();
    await expect(slowConv.prompt("After idle abort")).rejects.toThrow(
      /cancel|abort/i,
    );
    expect(slowHarness.isExited()).toBe(true);
    expect(
      slowHarness.signalsReceived.map((entry) => {
        return entry.signal;
      }),
    ).toEqual(["SIGTERM"]);

    const stdoutErrHarness = createFakeChild();
    const stdoutErrOpen = openWithHarness({ harness: stdoutErrHarness });
    stdoutErrHarness.emitReady();
    const stdoutErrConv = await stdoutErrOpen;
    const stdoutErrPrompt = stdoutErrConv.prompt("Stdout fails");
    await stdoutErrHarness.waitForSentCommands(1);
    stdoutErrHarness.emitStdoutError(new Error("stdout EIO"));
    await expect(stdoutErrPrompt).rejects.toThrow(/stdout.*EIO/i);
    await stdoutErrConv.close();

    const stderrErrHarness = createFakeChild();
    const stderrErrOpen = openWithHarness({ harness: stderrErrHarness });
    stderrErrHarness.emitReady();
    const stderrErrConv = await stderrErrOpen;
    const stderrErrPrompt = stderrErrConv.prompt("Stderr fails");
    await stderrErrHarness.waitForSentCommands(1);
    stderrErrHarness.emitStderrError(new Error("stderr EIO"));
    await expect(stderrErrPrompt).rejects.toThrow(/stderr.*EIO/i);
    await stderrErrConv.close();

    const toolResetHarness = createFakeChild();
    const toolResetOpen = openWithHarness({ harness: toolResetHarness });
    toolResetHarness.emitReady();
    const toolResetConv = await toolResetOpen;
    const toolResetPrompt = toolResetConv.prompt("Candidate cleared by tool");
    await toolResetHarness.waitForSentCommands(1);
    toolResetHarness.emitJson({
      id: toolResetHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    toolResetHarness.emitJson(
      createAssistantMessageEnd({
        text: '{"stale":true}',
        stopReason: "stop",
      }),
    );
    toolResetHarness.emitJson({
      type: "tool_execution_start",
      toolCallId: "read_mid",
      toolName: "read",
      args: { path: "src/date.ts" },
    });
    toolResetHarness.emitSettledStatus(1);
    toolResetHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(toolResetPrompt).rejects.toThrow(/final stop|text|response/i);
    await toolResetConv.close();

    const prematureSettledHarness = createFakeChild();
    const prematureSettledOpen = openWithHarness({
      harness: prematureSettledHarness,
    });
    prematureSettledHarness.emitReady();
    const prematureSettledConv = await prematureSettledOpen;
    const prematurePrompt = prematureSettledConv.prompt("Premature settled");
    await prematureSettledHarness.waitForSentCommands(1);
    prematureSettledHarness.emitJson({
      id: prematureSettledHarness.sentPrompts[0]?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    prematureSettledHarness.emitSettledStatus(1);
    prematureSettledHarness.emitJson({ type: "turn_start" });
    prematureSettledHarness.emitJson(
      createAssistantMessageEnd({ text: '{"late":true}', stopReason: "stop" }),
    );
    prematureSettledHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prematurePrompt).rejects.toThrow(/settled|status/i);
    await prematureSettledConv.close();
  });

  it("surfaces runtime pre-readiness stderr refusal after early stdout EOF, enforces startup stderr cap, escapes unsafe output, and falls back on unknown stderr", async () => {
    // 1. Early stdout EOF (empty stdout) followed asynchronously by a final
    // stderr
    // chunk containing runtime refusal + remedy, then child exits 1 with zero
    // prompts.
    const eofRefusalHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const eofRefusalOpen = openWithHarness({
      harness: eofRefusalHarness,
      startupTimeoutMs: 2_000,
    });
    eofRefusalHarness.emitStderr(
      "… Loading inkling-2-mini-128k into Ollama (one-time load)...\n",
    );
    eofRefusalHarness.endStdout();
    setTimeout(() => {
      eofRefusalHarness.emitStderr(
        [
          "\u001b[91m❌ magpie: Cannot cold-load inkling-2-mini-128k (initial check): observed 34100000000 bytes (31.76 GiB) available, required at least 34359738368 bytes (32.00 GiB).\u001b[39m",
          "\u001b[93m  ⚠️ Check `ollama ps`, free local memory or wait for other work to finish, then relaunch Magpie.\u001b[39m",
          "",
        ].join("\n"),
      );
      eofRefusalHarness.finishProcess(1, null);
    }, 15);
    let eofError: Error | undefined;
    try {
      await eofRefusalOpen;
    } catch (error: unknown) {
      eofError = error instanceof Error ? error : new Error(String(error));
    }
    expect(eofError).toBeDefined();
    expect(eofError?.message).toContain(
      "Cannot cold-load inkling-2-mini-128k (initial check)",
    );
    expect(eofError?.message).toContain("32.00 GiB");
    expect(eofError?.message).toContain("Check `ollama ps`");
    expect(eofError?.message).not.toContain("\u001b");
    expect(eofRefusalHarness.sentPrompts).toHaveLength(0);

    // 2. Escapes raw control bytes and bidi overrides inside startup refusal
    // lines.
    const unsafeCharsHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const unsafeCharsOpen = openWithHarness({ harness: unsafeCharsHarness });
    unsafeCharsHarness.emitStderr(
      "❌ magpie: Refused \u001b]0;spoof\u0007\u202ereason\n  ⚠️ Fix \u0007now\n",
    );
    unsafeCharsHarness.finishProcess(1, null);
    let unsafeError: Error | undefined;
    try {
      await unsafeCharsOpen;
    } catch (error: unknown) {
      unsafeError = error instanceof Error ? error : new Error(String(error));
    }
    expect(unsafeError).toBeDefined();
    expect(unsafeError?.message).toContain("\\x1b]0;spoof\\x07\\u202ereason");
    expect(unsafeError?.message).toContain("\\x07now");
    const hasRawUnsafeControl = [...(unsafeError?.message ?? "")].some(
      (character) => {
        const code = character.codePointAt(0) ?? 0;
        return code <= 0x1f || code === 0x202e;
      },
    );
    expect(hasRawUnsafeControl).toBe(false);
    expect(unsafeCharsHarness.sentPrompts).toHaveLength(0);

    // 3. Startup stderr size cap: flooding past the cap prevents late markers
    // beyond the cap from growing unboundedly and falls back cleanly.
    const cappedHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const cappedOpen = openWithHarness({ harness: cappedHarness });
    cappedHarness.emitStderr("z".repeat(16_384));
    cappedHarness.emitStderr(
      "\n❌ magpie: Late error beyond cap\n  ⚠️ Late remedy\n",
    );
    cappedHarness.finishProcess(1, null);
    await expect(cappedOpen).rejects.toThrow(
      /closed stdout before emitting planning readiness|exited unexpectedly before readiness/i,
    );
    expect(cappedHarness.sentPrompts).toHaveLength(0);

    // 4. Empty stderr keeps generic fallback with zero prompts sent.
    const emptyHarness = createFakeChild({ autoExitOnStdinEnd: false });
    const emptyOpen = openWithHarness({ harness: emptyHarness });
    emptyHarness.endStdout();
    setTimeout(() => {
      emptyHarness.finishProcess(1, null);
    }, 10);
    await expect(emptyOpen).rejects.toThrow(
      /closed stdout before emitting planning readiness/i,
    );
    expect(emptyHarness.sentPrompts).toHaveLength(0);

    // 5. Buffer is cleared once readiness arrives so post-ready stderr is
    // ignored.
    const postReadyHarness = createFakeChild();
    const postReadyOpen = openWithHarness({ harness: postReadyHarness });
    postReadyHarness.emitStderr("… Starting Magpie\n");
    postReadyHarness.emitReady();
    const postReadyConv = await postReadyOpen;
    postReadyHarness.emitStderr(
      "❌ magpie: Late post-ready stderr should not affect active prompt\n",
    );
    const pending = postReadyConv.prompt("After ready");
    await postReadyHarness.waitForSentCommands(1);
    postReadyHarness.finishProcess(1, null);
    await expect(pending).rejects.toThrow(
      /closed stdout unexpectedly before settlement|exited unexpectedly/i,
    );
    await postReadyConv.close();
  });
});
