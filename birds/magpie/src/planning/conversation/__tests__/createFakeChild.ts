import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ConversationChildProcess } from "../conversation.types.ts";
import { createPlanStatusEvent } from "./conversationTestHelpers.ts";

/** RPC command captured by the fake planning child. */
export type SentCommand = Record<string, unknown>;

/** Fields used to build a fixture assistant message event. */
export type AssistantMessageEndOptions = {
  text?: string;
  thinking?: string;
  stopReason?: string;
  content?: unknown[];
  errorMessage?: string;
};

/** Fields used to build a fixture planning status event. */
export type PlanStatusEventOptions = {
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

/** Fake child process, RPC events, and observed commands. */
export type FakeChildHarness = {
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
  waitForSentCommands: (expectedCommandCount: number) => Promise<void>;
  autoExitCode: number | null;
  autoExitOnStdinEnd: boolean;
};

/** Overrides for fake planning child process behavior. */
export type CreateFakeChildOptions = {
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
          ...createPlanStatusEvent({ phase: "ready", promptOrdinal: 0 }),
          ...overrides,
        })}\n`,
      );
    },
    emitSettledStatus: (promptOrdinal, overrides = {}) => {
      runtime.stdout.write(
        `${JSON.stringify({
          ...createPlanStatusEvent({ phase: "settled", promptOrdinal }),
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

function _createFakeProcess(
  runtime: FakeChildRuntimeState,
): ConversationChildProcess {
  return Object.assign(runtime.emitter, {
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
}

/** Creates an injectable fake `ChildProcess` with real Node pipes. */
export function createFakeChild(
  options: Readonly<CreateFakeChildOptions> = {},
): FakeChildHarness {
  const runtime = _createFakeChildRuntime(options.pid ?? 42_424);
  const harness: FakeChildHarness = {
    child: _createFakeProcess(runtime),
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
    waitForSentCommands: (expectedCommandCount) => {
      if (runtime.sentCommands.length >= expectedCommandCount) {
        return Promise.resolve();
      }
      return new Promise((resolvePromise) => {
        runtime.commandWaiters.push({
          count: expectedCommandCount,
          resolve: resolvePromise,
        });
      });
    },
    autoExitCode: options.autoExitCode ?? 0,
    autoExitOnStdinEnd: options.autoExitOnStdinEnd ?? true,
  };
  _attachFakeStdinListeners(runtime, harness);
  return harness;
}
