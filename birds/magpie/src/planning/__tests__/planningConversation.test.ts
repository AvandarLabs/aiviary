import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../runtime/session/buildStatus.ts";
import {
  MAX_RPC_FRAME_BYTES,
  openConversation,
  type ConversationChildProcess,
  type ConversationSpawnOptions,
} from "../conversation.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../readPolicy.ts";
import { MAX_PLANNING_RESPONSE_BYTES } from "../records/recordsPathHelpers.ts";

const _ENTRY_PATH = "/fake/aiviary/birds/magpie/src/main.ts";
const _RUN_ID = "0123456789abcdef0123456789abcdef";
const _CORRELATION = "fedcba9876543210fedcba9876543210";
const _CANONICAL_CWD = "/fake/workspace/project";
const _BIRD_HOME = "/fake/homes/magpie";

type SentCommand = Record<string, unknown>;

type AssistantMessageEndOptions = {
  text?: string;
  thinking?: string;
  stopReason?: string;
  content?: unknown[];
  errorMessage?: string;
};

type PlanStatusEventOptions = {
  phase: "ready" | "settled";
  promptOrdinal: number;
  runId?: string;
  correlation?: string;
  cwd?: string;
  statusKey?: string;
  rawStatusText?: string | undefined;
};

type RecordStdinCommandOptions = {
  line: string;
  stdinLines: string[];
  sentCommands: SentCommand[];
  sentPrompts: SentCommand[];
  sentAborts: SentCommand[];
  notify: () => void;
};

type FakeChildHarness = {
  child: ConversationChildProcess;
  stdinLines: string[];
  sentCommands: SentCommand[];
  sentPrompts: SentCommand[];
  sentAborts: SentCommand[];
  signalsReceived: Array<{ pid: number; signal: NodeJS.Signals }>;
  stdinEnded: () => boolean;
  isExited: () => boolean;
  emitStdout: (text: string | Buffer) => void;
  endStdout: () => void;
  emitJson: (payload: Readonly<Record<string, unknown>>) => void;
  emitStderr: (text: string | Buffer) => void;
  emitStdoutError: (error: Error) => void;
  emitStderrError: (error: Error) => void;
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

type FakeChildRuntimeState = {
  readonly emitter: EventEmitter;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly pid: number;
  readonly stdinLines: string[];
  readonly sentCommands: SentCommand[];
  readonly sentPrompts: SentCommand[];
  readonly sentAborts: SentCommand[];
  readonly signalsReceived: Array<{ pid: number; signal: NodeJS.Signals }>;
  readonly commandWaiters: Array<{ count: number; resolve: () => void }>;
  hasEndedStdin: boolean;
  closed: boolean;
  stdinBuffer: string;
};

type OpenWithHarnessOptions = {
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
function _createAssistantMessageEnd(
  options: Readonly<AssistantMessageEndOptions>,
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
function _createPlanStatusEvent(
  options: Readonly<PlanStatusEventOptions>,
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
  options: Readonly<RecordStdinCommandOptions>,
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

/** Resolves pending command-count waiters on `runtime`. */
function _notifyCommandWaiters(runtime: FakeChildRuntimeState): void {
  const remaining = runtime.commandWaiters.filter((waiter) => {
    if (runtime.sentCommands.length >= waiter.count) {
      waiter.resolve();
      return false;
    }
    return true;
  });
  runtime.commandWaiters.splice(0, runtime.commandWaiters.length, ...remaining);
}

/** Terminates the fake child streams and emits `exit` then `close`. */
function _finishFakeProcess(
  options: Readonly<{
    runtime: FakeChildRuntimeState;
    code: number | null;
    signal: NodeJS.Signals | null;
  }>,
): void {
  const { runtime, code, signal } = options;
  if (runtime.closed) {
    return;
  }
  runtime.closed = true;
  runtime.stdout.end();
  runtime.stderr.end();
  queueMicrotask(() => {
    runtime.emitter.emit("exit", code, signal);
    runtime.emitter.emit("close", code, signal);
  });
}

/** Attaches JSONL parsing and EOF auto-exit listeners to fake child stdin. */
function _attachFakeStdinListeners(
  runtime: FakeChildRuntimeState,
  harness: FakeChildHarness,
): void {
  const recordLine = (line: string): void => {
    _recordStdinCommand({
      line,
      stdinLines: runtime.stdinLines,
      sentCommands: runtime.sentCommands,
      sentPrompts: runtime.sentPrompts,
      sentAborts: runtime.sentAborts,
      notify: () => {
        _notifyCommandWaiters(runtime);
      },
    });
  };
  runtime.stdin.on("data", (chunk: Buffer) => {
    runtime.stdinBuffer += chunk.toString("utf8");
    const lines = runtime.stdinBuffer.split("\n");
    runtime.stdinBuffer = lines.pop() ?? "";
    lines.forEach(recordLine);
  });
  runtime.stdin.on("end", () => {
    runtime.hasEndedStdin = true;
    if (runtime.stdinBuffer.trim() !== "") {
      recordLine(runtime.stdinBuffer);
      runtime.stdinBuffer = "";
    }
    if (harness.autoExitOnStdinEnd) {
      harness.finishProcess(harness.autoExitCode, null);
    }
  });
}

/** Creates initial mutable pipe and event state for a fake child harness. */
function _createFakeChildRuntime(pid: number): FakeChildRuntimeState {
  return {
    emitter: new EventEmitter(),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid,
    stdinLines: [],
    sentCommands: [],
    sentPrompts: [],
    sentAborts: [],
    signalsReceived: [],
    commandWaiters: [],
    hasEndedStdin: false,
    closed: false,
    stdinBuffer: "",
  };
}

/** Builds stdio data and error emitter methods for a fake child harness. */
function _createFakeStreamEmitters(
  runtime: FakeChildRuntimeState,
): Pick<
  FakeChildHarness,
  | "emitStdout"
  | "endStdout"
  | "emitJson"
  | "emitStderr"
  | "emitStdoutError"
  | "emitStderrError"
> {
  return {
    emitStdout: (text) => {
      runtime.stdout.write(text);
    },
    endStdout: () => {
      runtime.stdout.end();
    },
    emitJson: (payload) => {
      runtime.stdout.write(`${JSON.stringify(payload)}\n`);
    },
    emitStderr: (text) => {
      runtime.stderr.write(text);
    },
    emitStdoutError: (error) => {
      runtime.stdout.emit("error", error);
    },
    emitStderrError: (error) => {
      runtime.stderr.emit("error", error);
    },
  };
}

/** Builds planning status and exit emitter methods for a fake child harness. */
function _createFakeLifecycleEmitters(
  runtime: FakeChildRuntimeState,
): Pick<
  FakeChildHarness,
  "emitReady" | "emitSettledStatus" | "finishProcess" | "emitSpawnError"
> {
  return {
    emitReady: (overrides = {}) => {
      runtime.stdout.write(
        `${JSON.stringify({
          ..._createPlanStatusEvent({ phase: "ready", promptOrdinal: 0 }),
          ...overrides,
        })}\n`,
      );
    },
    emitSettledStatus: (promptOrdinal, overrides = {}) => {
      runtime.stdout.write(
        `${JSON.stringify({
          ..._createPlanStatusEvent({ phase: "settled", promptOrdinal }),
          ...overrides,
        })}\n`,
      );
    },
    finishProcess: (code, signal = null) => {
      _finishFakeProcess({ runtime, code, signal });
    },
    emitSpawnError: (error) => {
      runtime.emitter.emit("error", error);
    },
  };
}

/** Creates an injectable fake `ChildProcess` with real Node pipes. */
function _createFakeChild(
  options: Readonly<CreateFakeChildOptions> = {},
): FakeChildHarness {
  const runtime = _createFakeChildRuntime(options.pid ?? 42_424);
  const child: ConversationChildProcess = Object.assign(runtime.emitter, {
    pid: runtime.pid,
    stdin: runtime.stdin,
    stdout: runtime.stdout,
    stderr: runtime.stderr,
    kill: (signal?: NodeJS.Signals | number): boolean => {
      const normalized: NodeJS.Signals =
        typeof signal === "string" ? signal : "SIGTERM";
      runtime.signalsReceived.push({ pid: runtime.pid, signal: normalized });
      return true;
    },
  });
  const harness: FakeChildHarness = {
    child,
    stdinLines: runtime.stdinLines,
    sentCommands: runtime.sentCommands,
    sentPrompts: runtime.sentPrompts,
    sentAborts: runtime.sentAborts,
    signalsReceived: runtime.signalsReceived,
    stdinEnded: () => {
      return runtime.hasEndedStdin;
    },
    isExited: () => {
      return runtime.closed;
    },
    ..._createFakeStreamEmitters(runtime),
    ..._createFakeLifecycleEmitters(runtime),
    waitForSentCommands: (count) => {
      if (runtime.sentCommands.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolvePromise) => {
        runtime.commandWaiters.push({ count, resolve: resolvePromise });
      });
    },
    autoExitCode: options.autoExitCode ?? 0,
    autoExitOnStdinEnd: options.autoExitOnStdinEnd ?? true,
  };
  _attachFakeStdinListeners(runtime, harness);
  return harness;
}

/** Opens a conversation against `harness` with short deterministic timeouts. */
function _openWithHarness(
  options: Readonly<OpenWithHarnessOptions>,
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

    const readyLine = `${JSON.stringify(_createPlanStatusEvent({ phase: "ready", promptOrdinal: 0 }))}\n`;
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
      _createAssistantMessageEnd({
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
        _createAssistantMessageEnd({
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
      _createAssistantMessageEnd({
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
      _createAssistantMessageEnd({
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
      _createPlanStatusEvent({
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
      _createPlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        correlation: "00000000000000000000000000000000",
      }),
    );
    harness.emitJson(
      _createPlanStatusEvent({
        phase: "ready",
        promptOrdinal: 0,
        cwd: "/fake/workspace/other",
      }),
    );
    harness.emitJson(
      _createPlanStatusEvent({
        phase: "settled",
        promptOrdinal: 1,
      }),
    );
    harness.finishProcess(0, null);

    await expect(openPromise).rejects.toThrow(/readiness|exited|closed/i);
    expect(harness.sentPrompts).toHaveLength(0);
  });

  it("accepts initial unready placeholder before waiting/ready and fails immediately on blocked transitions with zero prompts", async () => {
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

    const preflightFailHarness = _createFakeChild();
    const preflightFailOpen = _openWithHarness({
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
      const harness = _createFakeChild();
      const startedAt = Date.now();
      const openPromise = _openWithHarness({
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
      _createAssistantMessageEnd({ text: '{"stage":1}', stopReason: "stop" }),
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
      _createAssistantMessageEnd({ text: forgedSettled, stopReason: "stop" }),
    );
    staleHarness.emitSettledStatus(1);
    staleHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prompt2).rejects.toThrow(/settled|ordinal|status/i);
    await staleConv.close();

    const rejectedDispositions = ["queued", "handled"] as const;
    await rejectedDispositions.reduce<Promise<void>>(
      async (chain, disposition) => {
        await chain;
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
      },
      Promise.resolve(),
    );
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
      _createAssistantMessageEnd({ text: '{"ok":true}', stopReason: "stop" }),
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
      _createAssistantMessageEnd({
        text: '{"earlier":true}',
        stopReason: "stop",
      }),
    );
    guardStopHarness.emitJson({ type: "turn_start" });
    guardStopHarness.emitJson(
      _createAssistantMessageEnd({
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
      _createAssistantMessageEnd({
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
      _createAssistantMessageEnd({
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
      _createAssistantMessageEnd({ text: '{"ok":1}', stopReason: "stop" }),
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

  it("reaps child before prompt rejects on idle failure, handles stdout/stderr errors, and resets candidates on tool_execution_start or premature settled", async () => {
    const idleAbortController = new AbortController();
    const slowHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const slowOpen = _openWithHarness({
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

    const stdoutErrHarness = _createFakeChild();
    const stdoutErrOpen = _openWithHarness({ harness: stdoutErrHarness });
    stdoutErrHarness.emitReady();
    const stdoutErrConv = await stdoutErrOpen;
    const stdoutErrPrompt = stdoutErrConv.prompt("Stdout fails");
    await stdoutErrHarness.waitForSentCommands(1);
    stdoutErrHarness.emitStdoutError(new Error("stdout EIO"));
    await expect(stdoutErrPrompt).rejects.toThrow(/stdout.*EIO/i);
    await stdoutErrConv.close();

    const stderrErrHarness = _createFakeChild();
    const stderrErrOpen = _openWithHarness({ harness: stderrErrHarness });
    stderrErrHarness.emitReady();
    const stderrErrConv = await stderrErrOpen;
    const stderrErrPrompt = stderrErrConv.prompt("Stderr fails");
    await stderrErrHarness.waitForSentCommands(1);
    stderrErrHarness.emitStderrError(new Error("stderr EIO"));
    await expect(stderrErrPrompt).rejects.toThrow(/stderr.*EIO/i);
    await stderrErrConv.close();

    const toolResetHarness = _createFakeChild();
    const toolResetOpen = _openWithHarness({ harness: toolResetHarness });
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
      _createAssistantMessageEnd({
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

    const prematureSettledHarness = _createFakeChild();
    const prematureSettledOpen = _openWithHarness({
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
      _createAssistantMessageEnd({ text: '{"late":true}', stopReason: "stop" }),
    );
    prematureSettledHarness.emitJson({ type: "agent_settled", aborted: false });
    await expect(prematurePrompt).rejects.toThrow(/settled|status/i);
    await prematureSettledConv.close();
  });

  it("surfaces M3 pre-readiness stderr refusal after early stdout EOF, enforces startup stderr cap, escapes unsafe output, and falls back on unknown stderr", async () => {
    // 1. Early stdout EOF (empty stdout) followed asynchronously by a final stderr
    // chunk containing M3 refusal + remedy, then child exits 1 with zero prompts.
    const eofRefusalHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const eofRefusalOpen = _openWithHarness({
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

    // 2. Escapes raw control bytes and bidi overrides inside startup refusal lines.
    const unsafeCharsHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const unsafeCharsOpen = _openWithHarness({ harness: unsafeCharsHarness });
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
    const cappedHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const cappedOpen = _openWithHarness({ harness: cappedHarness });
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
    const emptyHarness = _createFakeChild({ autoExitOnStdinEnd: false });
    const emptyOpen = _openWithHarness({ harness: emptyHarness });
    emptyHarness.endStdout();
    setTimeout(() => {
      emptyHarness.finishProcess(1, null);
    }, 10);
    await expect(emptyOpen).rejects.toThrow(
      /closed stdout before emitting planning readiness/i,
    );
    expect(emptyHarness.sentPrompts).toHaveLength(0);

    // 5. Buffer is cleared once readiness arrives so post-ready stderr is ignored.
    const postReadyHarness = _createFakeChild();
    const postReadyOpen = _openWithHarness({ harness: postReadyHarness });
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
