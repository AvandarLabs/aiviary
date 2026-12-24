import { describe, expect, it } from "vitest";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../../runtime/session/buildStatus.ts";
import { formatPlanningStatusText } from "../../readPolicy/readPolicyStatusHelpers.ts";
import type { ConversationSpawnOptions } from "../conversation.types.ts";
import { openConversation } from "../openConversation.ts";
import { createFakeChild } from "./conversationFakeChildHelpers.ts";
import {
  CONVERSATION_BIRD_HOME,
  CONVERSATION_CANONICAL_CWD,
  CONVERSATION_CORRELATION,
  CONVERSATION_ENTRY_PATH,
  CONVERSATION_RUN_ID,
  createAssistantMessageEnd,
  createPlanStatusEvent,
  createScope,
  openWithHarness,
} from "./conversationTestHelpers.ts";

describe("planningConversation spawn, readiness, and framing", () => {
  it("spawns fixed RPC suffix with sterile env, accepts split UTF-8 JSONL, resets candidates between prompts, and closes idempotently", async () => {
    const harness = createFakeChild();
    let capturedCommand = "";
    let capturedArgs: readonly string[] = [];
    let capturedOptions: Readonly<ConversationSpawnOptions> | undefined;

    const openPromise = openWithHarness({
      harness,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/tester",
        PI_OFFLINE: "0",
        SECRET_TOKEN: "must-not-leak",
      },
      onSpawn: (command, args, spawnOptions) => {
        capturedCommand = command;
        capturedArgs = args;
        capturedOptions = spawnOptions;
      },
    });

    const readyLine = `${JSON.stringify(createPlanStatusEvent({ phase: "ready", promptOrdinal: 0 }))}\n`;
    const readyBytes = Buffer.from(readyLine, "utf8");
    harness.emitStdout(readyBytes.subarray(0, 17));
    harness.emitStdout(readyBytes.subarray(17, 43));
    harness.emitStdout(readyBytes.subarray(43));

    const conversation = await openPromise;
    expect(capturedCommand).toBe(process.execPath);
    expect(capturedArgs).toEqual([
      CONVERSATION_ENTRY_PATH,
      "--mode",
      "rpc",
      "--no-session",
      "--magpie-plan-rpc",
      `${CONVERSATION_RUN_ID}.${CONVERSATION_CORRELATION}`,
    ]);
    expect(capturedOptions).toMatchObject({
      cwd: CONVERSATION_CANONICAL_CWD,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(capturedOptions?.env["MAGPIE_HOME"]).toBe(CONVERSATION_BIRD_HOME);
    expect(capturedOptions?.env["SECRET_TOKEN"]).toBeUndefined();
    expect(capturedOptions?.env["PI_OFFLINE"]).toBeUndefined();

    const firstPromise = conversation.prompt("Explore dates");
    await harness.waitForSentCommands(1);
    const firstCommand = harness.sentPrompts[0];
    expect(firstCommand).toMatchObject({
      type: "prompt",
      message: "Explore dates",
    });

    // Split a multibyte UTF-8 JSONL frame and CRLF delimiter across writes.
    const startedEvent = `${JSON.stringify({
      id: firstCommand?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    })}\r\n`;
    harness.emitStdout(startedEvent.slice(0, startedEvent.length - 1));
    harness.emitStdout("\n");

    harness.emitJson({ type: "turn_start" });
    harness.emitJson({
      type: "tool_execution_start",
      toolCallId: "read_1",
      toolName: "read",
      args: { path: "src/date.ts" },
    });
    harness.emitJson({
      type: "tool_execution_end",
      toolCallId: "read_1",
      toolName: "read",
      isError: false,
      result: {
        content: [{ type: "text", text: "return null\n" }],
      },
    });
    harness.emitJson(
      createAssistantMessageEnd({
        text: "Tool turn prose that must be ignored",
        stopReason: "toolUse",
      }),
    );
    harness.emitJson({ type: "turn_start" });
    harness.emitJson({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "STREAMED_DELTA" },
    });
    const finalFrame = Buffer.from(
      `${JSON.stringify(
        createAssistantMessageEnd({
          thinking: "Internal reasoning that must never be returned",
          text: '{"ok":true,"note":"café"}',
          stopReason: "stop",
        }),
      )}\n`,
      "utf8",
    );
    const splitPoint = finalFrame.indexOf(0xc3) + 1;
    harness.emitStdout(finalFrame.subarray(0, splitPoint));
    harness.emitStdout(finalFrame.subarray(splitPoint));
    harness.emitSettledStatus(1);
    harness.emitJson({ type: "agent_settled", aborted: false });

    const firstResult = await firstPromise;
    expect(firstResult.text).toBe('{"ok":true,"note":"café"}');
    expect(firstResult.reads).toEqual([
      {
        toolCallId: "read_1",
        path: "src/date.ts",
        startLine: 1,
        endLine: 1,
        lines: ["return null"],
      },
    ]);

    const secondPromise = conversation.prompt("Draft plan");
    await harness.waitForSentCommands(2);
    const secondCommand = harness.sentPrompts[1];
    harness.emitJson({
      id: secondCommand?.["id"],
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    harness.emitJson({ type: "turn_start" });
    harness.emitJson(
      createAssistantMessageEnd({
        text: '{"draft":true}',
        stopReason: "stop",
      }),
    );
    harness.emitSettledStatus(2);
    harness.emitJson({ type: "agent_settled", aborted: false });

    const secondResult = await secondPromise;
    expect(secondResult).toEqual({ text: '{"draft":true}', reads: [] });
    expect(
      harness.sentCommands.every((command) => {
        return command["type"] === "prompt";
      }),
    ).toBe(true);

    await conversation.close();
    await conversation.close();
    expect(harness.stdinEnded()).toBe(true);
  });

  it("refuses forged readiness in text, wrong keys, or mismatched metadata and sends zero prompts", async () => {
    const harness = createFakeChild();
    const openPromise = openWithHarness({ harness, startupTimeoutMs: 120 });

    const authenticStatusText = formatPlanningStatusText({
      version: 1,
      phase: "ready",
      runId: CONVERSATION_RUN_ID,
      correlation: CONVERSATION_CORRELATION,
      cwd: CONVERSATION_CANONICAL_CWD,
      promptOrdinal: 0,
    });
    harness.emitJson(
      createAssistantMessageEnd({
        text: authenticStatusText,
        stopReason: "stop",
      }),
    );
    harness.emitJson({
      type: "extension_ui_request",
      id: "ui-notify",
      method: "notify",
      message: authenticStatusText,
    });
    harness.emitJson(
      createPlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        statusKey: "other-key",
      }),
    );
    harness.emitJson({
      type: "extension_ui_request",
      id: "ui-runtime-ready",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "ready · ollama/inkling-2-mini-128k · 1/1 · 10 GiB",
    });
    harness.emitJson(
      createPlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        correlation: "00000000000000000000000000000000",
      }),
    );
    harness.emitJson(
      createPlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        cwd: "/fake/workspace/other",
      }),
    );
    harness.emitJson(
      createPlanStatusEvent({
        phase: "settled",
        promptOrdinal: 1,
      }),
    );
    harness.finishProcess(0, null);

    await expect(openPromise).rejects.toThrow(/readiness|exited|closed/i);
    expect(harness.sentPrompts).toHaveLength(0);
  });

  it("accepts initial unready placeholder before waiting/ready and fails immediately on blocked transitions with zero prompts", async () => {
    const healthyHarness = createFakeChild();
    const healthyOpen = openWithHarness({ harness: healthyHarness });
    healthyHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-initial-placeholder",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    });
    healthyHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-waiting",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    });
    healthyHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-runtime-ready",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "ready · ollama/inkling-2-mini-128k · 1/1 · 10 GiB",
    });
    healthyHarness.emitReady();
    const healthyConv = await healthyOpen;
    await healthyConv.close();

    const preflightFailHarness = createFakeChild();
    const preflightFailOpen = openWithHarness({
      harness: preflightFailHarness,
      startupTimeoutMs: 5_000,
    });
    preflightFailHarness.emitStderr("Ollama preflight failed\n");
    preflightFailHarness.finishProcess(1, null);
    await expect(preflightFailOpen).rejects.toThrow(/exited|readiness/i);
    expect(preflightFailHarness.sentPrompts).toHaveLength(0);

    // Real M3 failure sequences: blocked -> waiting -> blocked, double blocked,
    // waiting -> blocked, and ready -> blocked must fail fast (never timeout).
    const failureSequences: ReadonlyArray<readonly string[]> = [
      [
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
        "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      ],
      [
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      ],
      [
        "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      ],
      [
        "ready · ollama/inkling-2-mini-128k · 1/1 · 10 GiB",
        "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      ],
    ];
    await failureSequences.reduce<Promise<void>>(async (chain, sequence) => {
      await chain;
      const harness = createFakeChild();
      const startedAt = Date.now();
      const openPromise = openWithHarness({
        harness,
        startupTimeoutMs: 5_000,
      });
      sequence.forEach((statusText, index) => {
        harness.emitJson({
          type: "extension_ui_request",
          id: `ui-seq-${index}`,
          method: "setStatus",
          statusKey: MAGPIE_RUNTIME_STATUS_KEY,
          statusText,
        });
      });
      await expect(openPromise).rejects.toThrow(/blocked|preflight|runtime/i);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(harness.sentPrompts).toHaveLength(0);
    }, Promise.resolve());
  });

  it("preserves refusal and remedy text on a fast blocked launch", async () => {
    const harness = createFakeChild();
    const startedAt = Date.now();
    const openPromise = openWithHarness({ harness, startupTimeoutMs: 5_000 });
    harness.emitStderr("❌ magpie: launch was refused\n");
    harness.emitStderr("⚠️ Remove the invalid planning launch flag.\n");
    ["initial", "latched"].forEach((phase) => {
      harness.emitJson({
        type: "extension_ui_request",
        id: `ui-blocked-${phase}`,
        method: "setStatus",
        statusKey: MAGPIE_RUNTIME_STATUS_KEY,
        statusText: "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      });
    });
    await expect(openPromise).rejects.toThrow("launch was refused");
    await expect(openPromise).rejects.toThrow("Remove the invalid planning");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(harness.sentPrompts).toHaveLength(0);
    expect(harness.sentAborts).toHaveLength(1);
    expect(harness.stdinEnded()).toBe(true);
    expect(harness.isExited()).toBe(true);
  });

  it("preserves a child refusal when readiness times out", async () => {
    const harness = createFakeChild();
    const openPromise = openWithHarness({ harness, startupTimeoutMs: 30 });
    harness.emitStderr("❌ magpie: launch was refused\n");
    await expect(openPromise).rejects.toThrow("launch was refused");
    expect(harness.sentPrompts).toHaveLength(0);
  });

  it("rejects startup timeout, escalates SIGTERM then SIGKILL to process group, and sends zero prompts", async () => {
    const harness = createFakeChild({ autoExitOnStdinEnd: false });
    const openPromise = openWithHarness({
      harness,
      startupTimeoutMs: 30,
      shutdownGraceMs: 25,
      killGraceMs: 25,
      onKillGroup: (_pid, signal) => {
        if (signal === "SIGKILL") {
          harness.finishProcess(null, "SIGKILL");
        }
      },
    });

    await expect(openPromise).rejects.toThrow(/timed out/i);
    expect(harness.sentPrompts).toHaveLength(0);
    expect(harness.stdinEnded()).toBe(true);
    expect(
      harness.signalsReceived.map((entry) => {
        return entry.signal;
      }),
    ).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("rejects pre-aborted signal and invalid runId without spawning a child", async () => {
    let spawnCount = 0;
    const controller = new AbortController();
    controller.abort();

    await expect(
      openConversation({
        entry: CONVERSATION_ENTRY_PATH,
        scope: createScope(),
        runId: CONVERSATION_RUN_ID,
        signal: controller.signal,
        spawnProcess: () => {
          spawnCount += 1;
          return createFakeChild().child;
        },
      }),
    ).rejects.toThrow(/cancel|abort/i);

    await expect(
      openConversation({
        entry: CONVERSATION_ENTRY_PATH,
        scope: createScope(),
        runId: "not-hex",
        spawnProcess: () => {
          spawnCount += 1;
          return createFakeChild().child;
        },
      }),
    ).rejects.toThrow(/runId/i);
    expect(spawnCount).toBe(0);
  });
});
