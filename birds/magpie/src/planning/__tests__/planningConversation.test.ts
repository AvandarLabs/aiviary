import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../runtime/session/buildStatus.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../readPolicy.ts";
import { MAX_PLANNING_RESPONSE_BYTES, type PlanningDepth } from "../records.ts";
import {
  MAX_RPC_FRAME_BYTES,
  openConversation,
  type ConversationChildProcess,
  type ConversationSpawnOptions,
} from "../conversation.ts";

const _ENTRY_PATH = "/fake/aiviary/birds/magpie/src/main.ts";
const _RUN_ID = "0123456789abcdef0123456789abcdef";
const _CORRELATION = "fedcba9876543210fedcba9876543210";
const _CANONICAL_CWD = "/fake/workspace/project";
const _BIRD_HOME = "/fake/homes/magpie";

type SentCommand = Record<string, unknown>;

type FakeChildHarness = {
  child: ConversationChildProcess;
  stdinLines: string[];
  sentCommands: SentCommand[];
  sentPrompts: SentCommand[];
  sentAborts: SentCommand[];
  signalsReceived: Array<{ pid: number; signal: NodeJS.Signals }>;
  stdinEnded: () => boolean;
  emitStdout: (text: string | Buffer) => void;
  emitJson: (payload: Readonly<Record<string, unknown>>) => void;
  emitStderr: (text: string | Buffer) => void;
  emitReady: (overrides?: Readonly<Record<string, unknown>>) => void;
  emitSettledStatus: (
    promptOrdinal: number,
    overrides?: Readonly<Record<string, unknown>>,
  ) => void;
  finishProcess: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitSpawnError: (error: Error) => void;
  waitForSentCommands: (count: number) => Promise<void>;
  autoExitCode: number | null;
  autoExitOnStdinEnd: boolean;
};

type CreateFakeChildOptions = {
  pid?: number;
  autoExitOnStdinEnd?: boolean;
  autoExitCode?: number | null;
};

/** Builds a valid synthetic `WorkspaceScope` for protocol unit tests. */
function _createScope(): WorkspaceScope {
  return {
    cwd: _CANONICAL_CWD,
    lexicalCwd: _CANONICAL_CWD,
    cwdIdentity: { dev: 1n, ino: 10n },
    rootIdentity: { dev: 1n, ino: 2n },
    birdHome: _BIRD_HOME,
    birdHomeIdentity: { dev: 1n, ino: 20n },
    isCaseInsensitive: false,
    git: { status: "none" },
    gitIdentities: [],
  };
}

/** Creates an assistant `message_end` event with configurable blocks/stop. */
function _makeAssistantMessageEnd(
  options: Readonly<{
    text?: string;
    thinking?: string;
    stopReason?: string;
    content?: unknown[];
    errorMessage?: string;
  }>,
): Record<string, unknown> {
  const defaultContent: unknown[] = [];
  if (options.thinking !== undefined) {
    defaultContent.push({ type: "thinking", thinking: options.thinking });
  }
  if (options.text !== undefined) {
    defaultContent.push({ type: "text", text: options.text });
  }
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: options.content ?? defaultContent,
      stopReason: options.stopReason ?? "stop",
      ...(options.errorMessage !== undefined
        ? { errorMessage: options.errorMessage }
        : {}),
    },
  };
}

/** Creates an authentic `magpie-plan` `setStatus` UI request event. */
function _makePlanStatusEvent(
  options: Readonly<{
    phase: "ready" | "settled";
    promptOrdinal: number;
    runId?: string;
    correlation?: string;
    cwd?: string;
    statusKey?: string;
    rawStatusText?: string | undefined;
  }>,
): Record<string, unknown> {
  const statusText =
    "rawStatusText" in options
      ? options.rawStatusText
      : formatPlanningStatusText({
          version: 1,
          phase: options.phase,
          runId: options.runId ?? _RUN_ID,
          correlation: options.correlation ?? _CORRELATION,
          cwd: options.cwd ?? _CANONICAL_CWD,
          promptOrdinal: options.promptOrdinal,
        });
  return {
    type: "extension_ui_request",
    id: `ui-${options.phase}-${options.promptOrdinal}`,
    method: "setStatus",
    statusKey: options.statusKey ?? MAGPIE_PLAN_STATUS_KEY,
    statusText,
  };
}

/** Records one parsed stdin line into command buckets and notifies waiters. */
function _recordStdinCommand(
  options: Readonly<{
    line: string;
    stdinLines: string[];
    sentCommands: SentCommand[];
    sentPrompts: SentCommand[];
    sentAborts: SentCommand[];
    notify: () => void;
  }>,
): void {
  const trimmed = options.line.trim();
  if (trimmed === "") {
    return;
  }
  options.stdinLines.push(trimmed);
  const parsed = JSON.parse(trimmed) as SentCommand;
  options.sentCommands.push(parsed);
  if (parsed["type"] === "prompt") {
    options.sentPrompts.push(parsed);
  }
  if (parsed["type"] === "abort") {
    options.sentAborts.push(parsed);
  }
  options.notify();
}

/** Creates an injectable fake `ChildProcess` with real Node pipes. */
function _createFakeChild(
  options: Readonly<CreateFakeChildOptions> = {},
): FakeChildHarness {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const pid = options.pid ?? 42_424;
  const stdinLines: string[] = [];
  const sentCommands: SentCommand[] = [];
  const sentPrompts: SentCommand[] = [];
  const sentAborts: SentCommand[] = [];
  const signalsReceived: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const commandWaiters: Array<{ count: number; resolve: () => void }> = [];
  let hasEndedStdin = false;
  let closed = false;
  let stdinBuffer = "";

  const notifyWaiters = (): void => {
    const remaining = commandWaiters.filter((waiter) => {
      if (sentCommands.length >= waiter.count) {
        waiter.resolve();
        return false;
      }
      return true;
    });
    commandWaiters.splice(0, commandWaiters.length, ...remaining);
  };

  const finishProcess = (
    code: number | null,
    signal: NodeJS.Signals | null = null,
  ): void => {
    if (closed) {
      return;
    }
    closed = true;
    stdout.end();
    stderr.end();
    queueMicrotask(() => {
      emitter.emit("exit", code, signal);
      emitter.emit("close", code, signal);
    });
  };

  const harness: FakeChildHarness = {
    child: Object.assign(emitter, {
      pid,
      stdin,
      stdout,
      stderr,
      kill: (signal?: NodeJS.Signals | number): boolean => {
        const normalized: NodeJS.Signals =
          typeof signal === "string" ? signal : "SIGTERM";
        signalsReceived.push({ pid, signal: normalized });
        return true;
      },
    }),
    stdinLines,
    sentCommands,
    sentPrompts,
    sentAborts,
    signalsReceived,
    stdinEnded: () => {
      return hasEndedStdin;
    },
    emitStdout: (text) => {
      stdout.write(text);
    },
    emitJson: (payload) => {
      stdout.write(`${JSON.stringify(payload)}\n`);
    },
    emitStderr: (text) => {
      stderr.write(text);
    },
    emitReady: (overrides = {}) => {
      stdout.write(
        `${JSON.stringify({
          ..._makePlanStatusEvent({ phase: "ready", promptOrdinal: 0 }),
          ...overrides,
        })}\n`,
      );
    },
    emitSettledStatus: (promptOrdinal, overrides = {}) => {
      stdout.write(
        `${JSON.stringify({
          ..._makePlanStatusEvent({ phase: "settled", promptOrdinal }),
          ...overrides,
        })}\n`,
      );
    },
    finishProcess,
    emitSpawnError: (error) => {
      emitter.emit("error", error);
    },
    waitForSentCommands: (count) => {
      if (sentCommands.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolvePromise) => {
        commandWaiters.push({ count, resolve: resolvePromise });
      });
    },
    autoExitCode: options.autoExitCode ?? 0,
    autoExitOnStdinEnd: options.autoExitOnStdinEnd ?? true,
  };

  stdin.on("data", (chunk: Buffer) => {
    stdinBuffer += chunk.toString("utf8");
    const lines = stdinBuffer.split("\n");
    stdinBuffer = lines.pop() ?? "";
    lines.forEach((line) => {
      _recordStdinCommand({
        line,
        stdinLines,
        sentCommands,
        sentPrompts,
        sentAborts,
        notify: notifyWaiters,
      });
    });
  });
  stdin.on("end", () => {
    hasEndedStdin = true;
    if (stdinBuffer.trim() !== "") {
      _recordStdinCommand({
        line: stdinBuffer,
        stdinLines,
        sentCommands,
        sentPrompts,
        sentAborts,
        notify: notifyWaiters,
      });
      stdinBuffer = "";
    }
    if (harness.autoExitOnStdinEnd) {
      finishProcess(harness.autoExitCode, null);
    }
  });
  return harness;
}

/** Opens a conversation against `harness` with short deterministic timeouts. */
function _openWithHarness(
  options: Readonly<{
    harness: FakeChildHarness;
    signal?: AbortSignal;
    startupTimeoutMs?: number;
    promptTimeoutMs?: number;
    shutdownGraceMs?: number;
    killGraceMs?: number;
    correlation?: string;
    env?: Readonly<Record<string, string | undefined>>;
    onSpawn?: (
      command: string,
      args: readonly string[],
      spawnOptions: Readonly<ConversationSpawnOptions>,
    ) => void;
    onKillGroup?: (pid: number, signal: NodeJS.Signals) => void;
  }>,
): ReturnType<typeof openConversation> {
  return openConversation({
    entry: _ENTRY_PATH,
    scope: _createScope(),
    runId: _RUN_ID,
    signal: options.signal,
    startupTimeoutMs: options.startupTimeoutMs ?? 500,
    promptTimeoutMs: options.promptTimeoutMs ?? 500,
    shutdownGraceMs: options.shutdownGraceMs ?? 40,
    killGraceMs: options.killGraceMs ?? 40,
    env: options.env,
    generateCorrelation: () => {
      return options.correlation ?? _CORRELATION;
    },
    spawnProcess: (command, args, spawnOptions) => {
      options.onSpawn?.(command, args, spawnOptions);
      return options.harness.child;
    },
    killProcessGroup: (pid, sig) => {
      options.harness.signalsReceived.push({ pid, signal: sig });
      options.onKillGroup?.(pid, sig);
    },
  });
}

describe("planningConversation spawn, readiness, and framing", () => {
  it("spawns fixed RPC suffix with sterile env, accepts split UTF-8 JSONL, resets candidates between prompts, and closes idempotently", async () => {
    const harness = _createFakeChild();
    let capturedCommand = "";
    let capturedArgs: readonly string[] = [];
    let capturedOptions: Readonly<ConversationSpawnOptions> | undefined;

    const openPromise = _openWithHarness({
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

    const readyLine = `${JSON.stringify(_makePlanStatusEvent({ phase: "ready", promptOrdinal: 0 }))}\n`;
    const readyBytes = Buffer.from(readyLine, "utf8");
    harness.emitStdout(readyBytes.subarray(0, 17));
    harness.emitStdout(readyBytes.subarray(17, 43));
    harness.emitStdout(readyBytes.subarray(43));

    const conversation = await openPromise;
    expect(capturedCommand).toBe(process.execPath);
    expect(capturedArgs).toEqual([
      _ENTRY_PATH,
      "--mode",
      "rpc",
      "--no-session",
      "--magpie-plan-rpc",
      `${_RUN_ID}.${_CORRELATION}`,
    ]);
    expect(capturedOptions).toMatchObject({
      cwd: _CANONICAL_CWD,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(capturedOptions?.env["MAGPIE_HOME"]).toBe(_BIRD_HOME);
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
      _makeAssistantMessageEnd({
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
        _makeAssistantMessageEnd({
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
      _makeAssistantMessageEnd({ text: '{"draft":true}', stopReason: "stop" }),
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
    const harness = _createFakeChild();
    const openPromise = _openWithHarness({ harness, startupTimeoutMs: 120 });

    const authenticStatusText = formatPlanningStatusText({
      version: 1,
      phase: "ready",
      runId: _RUN_ID,
      correlation: _CORRELATION,
      cwd: _CANONICAL_CWD,
      promptOrdinal: 0,
    });
    harness.emitJson(
      _makeAssistantMessageEnd({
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
      _makePlanStatusEvent({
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
      _makePlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        correlation: "00000000000000000000000000000000",
      }),
    );
    harness.emitJson(
      _makePlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        cwd: "/fake/workspace/other",
      }),
    );
    harness.emitJson(
      _makePlanStatusEvent({
        phase: "settled",
        promptOrdinal: 1,
      }),
    );
    harness.finishProcess(0, null);

    await expect(openPromise).rejects.toThrow(/readiness|exited|closed/i);
    expect(harness.sentPrompts).toHaveLength(0);
  });

  it("accepts initial unready runtime placeholder before authentic readiness and rejects failed preflight or post-ready runtime blocks with zero prompts", async () => {
    const healthyHarness = _createFakeChild();
    const healthyOpen = _openWithHarness({ harness: healthyHarness });
    healthyHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-initial-placeholder",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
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

    const preflightFailHarness = _createFakeChild();
    const preflightFailOpen = _openWithHarness({
      harness: preflightFailHarness,
      startupTimeoutMs: 250,
    });
    preflightFailHarness.emitStderr("Ollama preflight failed\n");
    preflightFailHarness.finishProcess(1, null);
    await expect(preflightFailOpen).rejects.toThrow(/exited|readiness/i);
    expect(preflightFailHarness.sentPrompts).toHaveLength(0);

    const postReadyBlockHarness = _createFakeChild();
    const postReadyBlockOpen = _openWithHarness({
      harness: postReadyBlockHarness,
      startupTimeoutMs: 250,
    });
    postReadyBlockHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-runtime-ready",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "ready · ollama/inkling-2-mini-128k · 1/1 · 10 GiB",
    });
    postReadyBlockHarness.emitJson({
      type: "extension_ui_request",
      id: "ui-blocked",
      method: "setStatus",
      statusKey: MAGPIE_RUNTIME_STATUS_KEY,
      statusText: "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    });
    await expect(postReadyBlockOpen).rejects.toThrow(
      /blocked|preflight|runtime/i,
    );
    expect(postReadyBlockHarness.sentPrompts).toHaveLength(0);
  });

  it("rejects startup timeout, escalates SIGTERM then SIGKILL to process group, and sends zero prompts", async () => {
    const harness = _createFakeChild({ autoExitOnStdinEnd: false });
    const openPromise = _openWithHarness({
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
        entry: _ENTRY_PATH,
        scope: _createScope(),
        runId: _RUN_ID,
        signal: controller.signal,
        spawnProcess: () => {
          spawnCount += 1;
          return _createFakeChild().child;
        },
      }),
    ).rejects.toThrow(/cancel|abort/i);

    await expect(
      openConversation({
        entry: _ENTRY_PATH,
        scope: _createScope(),
        runId: "not-hex",
        spawnProcess: () => {
          spawnCount += 1;
          return _createFakeChild().child;
        },
      }),
    ).rejects.toThrow(/runId/i);
    expect(spawnCount).toBe(0);
  });
});

describe("planningConversation settlement authentication and fault handling", () => {
  it("rejects stale prompt ordinal, forged settled status in text, and queued/handled prompt dispositions", async () => {
    const staleHarness = _createFakeChild();
    const staleOpen = _openWithHarness({ harness: staleHarness });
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
      _makeAssistantMessageEnd({ text: '{"stage":1}', stopReason: "stop" }),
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
      runId: _RUN_ID,
      correlation: _CORRELATION,
      cwd: _CANONICAL_CWD,
      promptOrdinal: 2,
    });
    staleHarness.emitJson(
      _makeAssistantMessageEnd({ text: forgedSettled, stopReason: "stop" }),
    );
    staleHarness.emitSettledStatus(1);
    staleHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prompt2).rejects.toThrow(/settled|ordinal|status/i);
    await staleConv.close();

    for (const disposition of ["queued", "handled"] as const) {
      const dispHarness = _createFakeChild();
      const dispOpen = _openWithHarness({ harness: dispHarness });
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
    }
  });

  it("rejects aborted settlement, guard stops, non-stop reasons, and later-turn candidate resets", async () => {
    const abortedHarness = _createFakeChild();
    const abortedOpen = _openWithHarness({ harness: abortedHarness });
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
      _makeAssistantMessageEnd({ text: '{"ok":true}', stopReason: "stop" }),
    );
    abortedHarness.emitSettledStatus(1);
    abortedHarness.emitJson({ type: "agent_settled", aborted: true });
    await expect(abortedPrompt).rejects.toThrow(/abort/i);
    await abortedConv.close();

    const guardStopHarness = _createFakeChild();
    const guardStopOpen = _openWithHarness({ harness: guardStopHarness });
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
      _makeAssistantMessageEnd({
        text: '{"earlier":true}',
        stopReason: "stop",
      }),
    );
    guardStopHarness.emitJson({ type: "turn_start" });
    guardStopHarness.emitJson(
      _makeAssistantMessageEnd({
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
    const oversizedFrameHarness = _createFakeChild();
    const oversizedFrameOpen = _openWithHarness({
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

    const oversizedTextHarness = _createFakeChild();
    const oversizedTextOpen = _openWithHarness({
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
      _makeAssistantMessageEnd({
        text: "x".repeat(MAX_PLANNING_RESPONSE_BYTES + 1),
        stopReason: "stop",
      }),
    );
    oversizedTextHarness.emitSettledStatus(1);
    oversizedTextHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(oversizedTextPrompt).rejects.toThrow(/64 KiB|oversized/i);
    await oversizedTextConv.close();

    const lostHarness = _createFakeChild();
    const lostOpen = _openWithHarness({ harness: lostHarness });
    lostHarness.emitReady();
    const lostConv = await lostOpen;
    const lostPrompt = lostConv.prompt("Child dies");
    await lostHarness.waitForSentCommands(1);
    lostHarness.emitStderr("x".repeat(65_536));
    lostHarness.finishProcess(137, null);
    await expect(lostPrompt).rejects.toThrow(/exited|closed|lost/i);
    await lostConv.close();

    const timeoutHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const timeoutOpen = _openWithHarness({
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
    const cancelHarness = _createFakeChild();
    const cancelOpen = _openWithHarness({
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

    const abnormalCloseHarness = _createFakeChild({ autoExitCode: 2 });
    const abnormalCloseOpen = _openWithHarness({
      harness: abnormalCloseHarness,
    });
    abnormalCloseHarness.emitReady();
    const abnormalCloseConv = await abnormalCloseOpen;
    await expect(abnormalCloseConv.close()).rejects.toThrow(
      /abnormal|exit|code 2/i,
    );
  });

  it("rejects reasoning-only assistant messages and spawn process errors", async () => {
    const reasoningHarness = _createFakeChild();
    const reasoningOpen = _openWithHarness({ harness: reasoningHarness });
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
      _makeAssistantMessageEnd({
        thinking: "Only reasoning block without text",
        stopReason: "stop",
      }),
    );
    reasoningHarness.emitSettledStatus(1);
    reasoningHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(reasoningPrompt).rejects.toThrow(/text|incomplete|empty/i);
    await reasoningConv.close();

    const errorHarness = _createFakeChild();
    const errorOpen = _openWithHarness({ harness: errorHarness });
    queueMicrotask(() => {
      errorHarness.emitSpawnError(new Error("spawn ENOENT"));
    });
    await expect(errorOpen).rejects.toThrow(/spawn ENOENT/i);
    expect(errorHarness.sentPrompts).toHaveLength(0);
    const depthCheck: PlanningDepth = "full";
    expect(depthCheck).toBe("full");
  });

  it("rejects duplicate ready status, interactive dialogs, invalid JSON/UTF-8, concurrent prompts, idle crashes, and hung close escalation", async () => {
    const dupReadyHarness = _createFakeChild();
    const dupReadyOpen = _openWithHarness({ harness: dupReadyHarness });
    dupReadyHarness.emitReady();
    const dupReadyConv = await dupReadyOpen;
    dupReadyHarness.emitReady();
    await expect(dupReadyConv.prompt("After replacement")).rejects.toThrow(
      /duplicate|ready/i,
    );
    await expect(dupReadyConv.close()).rejects.toThrow(/duplicate|ready/i);

    const dialogHarness = _createFakeChild();
    const dialogOpen = _openWithHarness({ harness: dialogHarness });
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

    const badJsonHarness = _createFakeChild();
    const badJsonOpen = _openWithHarness({ harness: badJsonHarness });
    badJsonHarness.emitStdout("{malformed json\n");
    await expect(badJsonOpen).rejects.toThrow(/malformed JSON|UTF-8/i);
    expect(badJsonHarness.sentPrompts).toHaveLength(0);

    const badUtf8Harness = _createFakeChild();
    const badUtf8Open = _openWithHarness({ harness: badUtf8Harness });
    badUtf8Harness.emitStdout(Buffer.from([0xff, 0xfe, 0x0a]));
    await expect(badUtf8Open).rejects.toThrow(/UTF-8|malformed JSON/i);
    expect(badUtf8Harness.sentPrompts).toHaveLength(0);

    const serialHarness = _createFakeChild();
    const serialOpen = _openWithHarness({ harness: serialHarness });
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
      _makeAssistantMessageEnd({ text: '{"ok":1}', stopReason: "stop" }),
    );
    serialHarness.emitSettledStatus(1);
    serialHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(first).resolves.toMatchObject({ text: '{"ok":1}' });
    await serialConv.close();

    const idleCrashHarness = _createFakeChild();
    const idleCrashOpen = _openWithHarness({ harness: idleCrashHarness });
    idleCrashHarness.emitReady();
    const idleCrashConv = await idleCrashOpen;
    idleCrashHarness.finishProcess(1, null);
    await new Promise((resolveTick) => {
      setTimeout(resolveTick, 10);
    });
    await expect(idleCrashConv.close()).rejects.toThrow(/exited|closed/i);

    const hungCloseHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const hungCloseOpen = _openWithHarness({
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
});
