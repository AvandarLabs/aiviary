import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import { READY_EVENT_SCHEMA, RPC_RESPONSE_SCHEMA } from "./probeSchemas.ts";
import type { RunChildOptions, RunChildResult } from "./probeTypes.ts";

const CHILD_READY_POLL_MS = 25;
const DEFAULT_TEARDOWN_DEADLINE_MS = 3_000;

/** Inline Python PTY driver used to exercise interactive TUI launches. */
export const PTY_DRIVER = `
import os, pty, select, signal, subprocess, sys
ack_path = sys.argv[1]
argv = sys.argv[2:]
master, slave = pty.openpty()
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
def forward(signum, _frame):
    if proc.poll() is None:
        try:
            proc.send_signal(signum)
            if ack_path:
                with open(ack_path, "w", encoding="utf-8") as handle:
                    handle.write(f"{signum}\\n")
        except ProcessLookupError:
            pass
signal.signal(signal.SIGTERM, forward)
signal.signal(signal.SIGINT, forward)
out = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            out.extend(data)
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except OSError:
            break
    if proc.poll() is not None:
        break
os.close(master)
code = proc.wait()
sys.exit(code if code >= 0 else 128 + (-code))
`;

/** Returns true when `child.stdin` is open and ready for RPC command writes. */
function _canWriteToChild(child: ChildProcess, isClosed: boolean): boolean {
  return (
    !isClosed &&
    child.exitCode === null &&
    child.signalCode === null &&
    child.stdin !== null &&
    !child.stdin.destroyed &&
    !child.stdin.writableEnded
  );
}

/** Parses one stdout line as a validated JSON-RPC response when applicable. */
function _parseRpcResponseLine(
  line: string,
): Record<string, unknown> | undefined {
  if (!line.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const checked = RPC_RESPONSE_SCHEMA.safeParse(JSON.parse(line));
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

type RpcSessionState = {
  lineBuffer: string;
  sentIndex: number;
  receivedForCurrent: boolean;
  isClosed: boolean;
  activeTimer: ReturnType<typeof setTimeout> | undefined;
};

/** Drives an RPC session over stdin/stdout, awaiting one response per cmd. */
function _driveRpcSession(
  child: ChildProcess,
  commands: readonly string[],
  responses: Array<Record<string, unknown>>,
): { onChunk: (chunk: string) => void; cleanup: () => void } {
  const state: RpcSessionState = {
    lineBuffer: "",
    sentIndex: 0,
    receivedForCurrent: false,
    isClosed: false,
    activeTimer: undefined,
  };
  child.stdin?.on("error", () => {});
  const sendCommand = (): void => {
    state.activeTimer = undefined;
    if (!_canWriteToChild(child, state.isClosed) || child.stdin === null) {
      return;
    }
    if (state.sentIndex >= commands.length) {
      child.stdin.end();
      return;
    }
    const commandLine = commands[state.sentIndex];
    state.sentIndex += 1;
    state.receivedForCurrent = false;
    child.stdin.write(`${commandLine}\n`);
  };
  const schedule = (delayMs: number): void => {
    if (!state.isClosed) {
      clearTimeout(state.activeTimer);
      state.activeTimer = setTimeout(sendCommand, delayMs);
    }
  };
  schedule(150);
  return {
    onChunk: (chunk: string) => {
      _handleRpcChunk(chunk, state, responses, schedule);
    },
    cleanup: () => {
      state.isClosed = true;
      clearTimeout(state.activeTimer);
      state.activeTimer = undefined;
    },
  };
}

/** Splits an incoming stdout chunk into lines and records RPC responses. */
function _handleRpcChunk(
  chunk: string,
  state: RpcSessionState,
  responses: Array<Record<string, unknown>>,
  schedule: (delayMs: number) => void,
): void {
  state.lineBuffer += chunk;
  const lines = state.lineBuffer.split("\n");
  state.lineBuffer = lines.pop() ?? "";
  for (const line of lines) {
    const parsed = _parseRpcResponseLine(line);
    if (parsed !== undefined) {
      responses.push(parsed);
      if (!state.receivedForCurrent) {
        state.receivedForCurrent = true;
        schedule(50);
      }
    }
  }
}

/** Writes non-RPC stdin input and closes stdin when configured. */
function _configurePlainStdin(
  child: ChildProcess,
  options: Readonly<RunChildOptions>,
): void {
  if (child.stdin === null) {
    return;
  }
  child.stdin.on("error", () => {});
  if (options.input !== undefined) {
    child.stdin.write(options.input);
  }
  if (
    options.closeStdinImmediately !== false &&
    options.signalAfterMs === undefined &&
    options.signalWhenChildReady !== true
  ) {
    child.stdin.end();
  }
}

/** Returns true when `rawLine` is a `child` ready event for the target. */
function _matchesChildReadyLine(
  rawLine: string,
  expectedChildSuffix: string | undefined,
): boolean {
  const line = rawLine.trim();
  if (line === "") {
    return false;
  }
  try {
    const checked = READY_EVENT_SCHEMA.safeParse(JSON.parse(line));
    if (!checked.success || checked.data.role !== "child") {
      return false;
    }
    if (expectedChildSuffix === undefined) {
      return true;
    }
    const scriptArg = checked.data.argv?.[1];
    return (
      typeof scriptArg === "string" && scriptArg.endsWith(expectedChildSuffix)
    );
  } catch {
    return false;
  }
}

type ReadyReadState = {
  offset: number;
  remainder: string;
  decoder: TextDecoder;
};

/** Incrementally scans new bytes appended to `watchPath` for child ready. */
async function _pollIncrementalReady(
  watchPath: string,
  state: ReadyReadState,
  expectedChildSuffix: string | undefined,
): Promise<boolean> {
  const handle = await open(watchPath, "r");
  try {
    const stats = await handle.stat();
    if (stats.size <= state.offset) {
      return false;
    }
    const pendingBytes = stats.size - state.offset;
    const buffer = Buffer.allocUnsafe(pendingBytes);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      pendingBytes,
      state.offset,
    );
    state.offset += bytesRead;
    if (bytesRead === 0) {
      return false;
    }
    const decoded = state.decoder.decode(buffer.subarray(0, bytesRead), {
      stream: true,
    });
    const combined = `${state.remainder}${decoded}`;
    const lines = combined.split("\n");
    state.remainder = lines.pop() ?? "";
    return lines.some((line) => {
      return _matchesChildReadyLine(line, expectedChildSuffix);
    });
  } finally {
    await handle.close();
  }
}

/** Sends `signal` to a live child once and returns true when accepted. */
function _deliverLiveSignal(
  child: ChildProcess,
  signal: NodeJS.Signals,
): boolean {
  if (child.exitCode !== null || child.signalCode !== null) {
    return false;
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

type ChildReadySignalOptions = {
  child: ChildProcess;
  watchPath: string;
  signal: NodeJS.Signals;
  delayAfterReadyMs: number;
  expectedChildSuffix?: string;
  onDelivered: () => void;
};

/** Runs one incremental poll tick and arms signal delivery once ready. */
function _pollChildReadyTick(options: {
  signalOptions: Readonly<ChildReadySignalOptions>;
  readState: ReadyReadState;
  isStopped: () => boolean;
  onReady: () => void;
  onDone: () => void;
}): void {
  void _pollIncrementalReady(
    options.signalOptions.watchPath,
    options.readState,
    options.signalOptions.expectedChildSuffix,
  )
    .then((ready) => {
      if (!options.isStopped() && ready) {
        options.onReady();
      }
    })
    .catch(() => {})
    .finally(options.onDone);
}

/** Creates initial empty incremental-read state for child readiness. */
function _createReadyReadState(): ReadyReadState {
  return {
    offset: 0,
    remainder: "",
    decoder: new TextDecoder("utf-8", { fatal: false }),
  };
}

/** Schedules delayed or immediate signal delivery after child readiness. */
function _scheduleChildReadySignal(
  options: Readonly<ChildReadySignalOptions>,
): () => void {
  let stopped = false;
  let polling = false;
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  const readState = _createReadyReadState();
  const sendSignal = (): void => {
    if (!stopped && _deliverLiveSignal(options.child, options.signal)) {
      options.onDelivered();
    }
  };
  const onReady = (): void => {
    clearInterval(pollTimer);
    if (options.delayAfterReadyMs > 0) {
      delayTimer = setTimeout(sendSignal, options.delayAfterReadyMs);
      delayTimer.unref();
      return;
    }
    sendSignal();
  };
  const pollTimer = setInterval(() => {
    if (stopped || polling) {
      return;
    }
    polling = true;
    _pollChildReadyTick({
      signalOptions: options,
      readState,
      isStopped: () => {
        return stopped;
      },
      onReady,
      onDone: () => {
        polling = false;
      },
    });
  }, CHILD_READY_POLL_MS);
  pollTimer.unref();
  return () => {
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(delayTimer);
  };
}

type ChildTimerControls = {
  stopSignalTrigger: () => void;
  cleanup: () => void;
  wasSignalDelivered: () => boolean;
};

/** Configures gated or timed signal delivery and returns its cancel fn. */
function _startSignalTrigger(
  child: ChildProcess,
  options: Readonly<RunChildOptions>,
  signal: NodeJS.Signals,
  onDelivered: () => void,
): () => void {
  const watchPath = options.readyPath ?? options.logPath;
  if (options.signalWhenChildReady === true && watchPath !== undefined) {
    return _scheduleChildReadySignal({
      child,
      watchPath,
      signal,
      delayAfterReadyMs: options.signalAfterMs ?? 0,
      expectedChildSuffix: options.signalReadyChildSuffix,
      onDelivered,
    });
  }
  if (options.signalAfterMs !== undefined) {
    const signalTimer = setTimeout(() => {
      if (_deliverLiveSignal(child, signal)) {
        onDelivered();
      }
    }, options.signalAfterMs);
    return () => {
      clearTimeout(signalTimer);
    };
  }
  return () => {};
}

/** Attaches signal and timeout timers to an observed child process. */
function _attachChildTimers(
  child: ChildProcess,
  options: Readonly<RunChildOptions>,
  onCleanup: () => void,
  onTimeout: (error: Error) => void,
): ChildTimerControls {
  const signal = options.signal ?? "SIGTERM";
  let signalDelivered = false;
  const cancelSignalTrigger = _startSignalTrigger(
    child,
    options,
    signal,
    () => {
      signalDelivered = true;
    },
  );
  const cleanup = (): void => {
    cancelSignalTrigger();
    clearTimeout(timeoutTimer);
    onCleanup();
  };
  const timeoutTimer = setTimeout(() => {
    cleanup();
    onTimeout(new Error(`probeLaunch timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);
  return {
    stopSignalTrigger: cancelSignalTrigger,
    cleanup,
    wasSignalDelivered: () => {
      return signalDelivered;
    },
  };
}

/** Checks whether the PTY driver confirmed forwarding `signal` to wrapper. */
async function _didPtyForwardSignal(
  ackPath: string,
  signal: NodeJS.Signals,
): Promise<boolean> {
  const expected = osConstants.signals[signal];
  if (expected === undefined) {
    return false;
  }
  const raw = await readFile(ackPath, "utf8").catch(() => {
    return "";
  });
  return Number.parseInt(raw.trim(), 10) === expected;
}

type FinalizeClosedChildOptions = {
  child: ChildProcess;
  options: Readonly<RunChildOptions>;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: Readonly<{ stdout: string; stderr: string }>;
  rpcResponses: Array<Record<string, unknown>>;
  timedOutError: Error | undefined;
  teardownMs: number;
  rawSignalDelivered: boolean;
};

/** Confirms process-group exit and builds the final `RunChildResult`. */
async function _finalizeClosedChild(
  params: Readonly<FinalizeClosedChildOptions>,
): Promise<RunChildResult> {
  const { child, options, timedOutError, teardownMs } = params;
  const groupExited = await ensureProcessGroupExited(child, {
    forceImmediateKill: timedOutError !== undefined,
    timeoutMs: teardownMs,
  });
  if (timedOutError !== undefined) {
    if (!groupExited) {
      throw new Error(
        `${timedOutError.message}; observed process group failed to exit`,
        { cause: timedOutError },
      );
    }
    throw timedOutError;
  }
  if (!groupExited) {
    throw new Error(
      `Observed process group ${child.pid ?? "unknown"} failed to exit cleanly.`,
    );
  }
  const signalDelivered =
    params.rawSignalDelivered &&
    (options.ptySignalAckPath === undefined ||
      (await _didPtyForwardSignal(
        options.ptySignalAckPath,
        options.signal ?? "SIGTERM",
      )));
  return {
    exitCode: params.exitCode,
    signal: params.signal,
    signalDelivered,
    ...params.output,
    rpcResponses: params.rpcResponses,
  };
}

/** Attaches stdout/stderr capture and stdin/RPC wiring to a child process. */
function _wireChildIo(
  child: ChildProcess,
  options: Readonly<RunChildOptions>,
  rpcResponses: Array<Record<string, unknown>>,
  output: { stdout: string; stderr: string },
): { cleanup: () => void } | undefined {
  const rpcDriver =
    options.rpcCommands !== undefined && options.rpcCommands.length > 0
      ? _driveRpcSession(child, options.rpcCommands, rpcResponses)
      : undefined;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output.stdout += chunk;
    rpcDriver?.onChunk(chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    output.stderr += chunk;
  });
  if (rpcDriver === undefined) {
    _configurePlainStdin(child, options);
  }
  return rpcDriver;
}

type StartTeardownDeadlineOptions = {
  child: ChildProcess;
  timedOutError: Error;
  teardownMs: number;
  settleReject: (error: Error) => void;
};

/** Forces stdio close and rejects if timed-out child fails to close in time. */
function _startTeardownDeadline(
  options: Readonly<StartTeardownDeadlineOptions>,
): ReturnType<typeof setTimeout> {
  const { child, timedOutError, teardownMs, settleReject } = options;
  return setTimeout(() => {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    void ensureProcessGroupExited(child, {
      forceImmediateKill: true,
      timeoutMs: 250,
    }).then(() => {
      settleReject(
        new Error(
          `${timedOutError.message}; process teardown did not complete within ${teardownMs}ms`,
          { cause: timedOutError },
        ),
      );
    });
  }, teardownMs);
}

type BindChildLifecycleOptions = {
  child: ChildProcess;
  options: Readonly<RunChildOptions>;
  output: { stdout: string; stderr: string };
  rpcResponses: Array<Record<string, unknown>>;
  timers: ChildTimerControls;
  teardownMs: number;
  getTimedOutError: () => Error | undefined;
  settleResolve: (result: RunChildResult) => void;
  settleReject: (error: Error) => void;
};

/** Binds exit, error, and close handlers with one settlement path. */
function _bindChildLifecycle(
  params: Readonly<BindChildLifecycleOptions>,
): void {
  const { child, timers, teardownMs, settleResolve, settleReject } = params;
  child.once("exit", () => {
    timers.stopSignalTrigger();
  });
  child.once("error", (error) => {
    timers.cleanup();
    void ensureProcessGroupExited(child, {
      forceImmediateKill: true,
      timeoutMs: teardownMs,
    }).then((groupExited) => {
      settleReject(
        groupExited
          ? error
          : new Error(
              `${error.message}; observed process group failed to exit`,
              { cause: error },
            ),
      );
    });
  });
  child.once("close", (exitCode, signal) => {
    timers.cleanup();
    void _finalizeClosedChild({
      child,
      options: params.options,
      exitCode,
      signal,
      output: params.output,
      rpcResponses: params.rpcResponses,
      timedOutError: params.getTimedOutError(),
      teardownMs,
      rawSignalDelivered: timers.wasSignalDelivered(),
    }).then(settleResolve, settleReject);
  });
}

/** Creates a single-fire promise settlement gate with teardown-timer cleanup. */
function _createSettlementGate(
  resolvePromise: (result: RunChildResult) => void,
  reject: (error: Error) => void,
): {
  isSettled: () => boolean;
  setTeardownTimer: (timer: ReturnType<typeof setTimeout>) => void;
  settleResolve: (result: RunChildResult) => void;
  settleReject: (error: Error) => void;
} {
  let settled = false;
  let teardownTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    isSettled: () => {
      return settled;
    },
    setTeardownTimer: (timer) => {
      teardownTimer = timer;
    },
    settleResolve: (result) => {
      if (!settled) {
        settled = true;
        clearTimeout(teardownTimer);
        resolvePromise(result);
      }
    },
    settleReject: (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(teardownTimer);
        reject(error);
      }
    },
  };
}

/** Spawns the detached child process for `runObservedChild`. */
function _spawnObservedProcess(
  options: Readonly<RunChildOptions>,
): ChildProcess {
  return spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    detached: process.platform !== "win32",
  });
}

/** Builds the timeout handler that signals KILL and arms teardown deadline. */
function _createTimeoutHandler(options: {
  child: ChildProcess;
  teardownMs: number;
  gate: ReturnType<typeof _createSettlementGate>;
  onRecorded: (error: Error) => void;
}): (timeoutError: Error) => void {
  let triggered = false;
  return (timeoutError) => {
    if (triggered || options.gate.isSettled()) {
      return;
    }
    triggered = true;
    options.onRecorded(timeoutError);
    signalProcessGroup(options.child, "SIGKILL");
    options.gate.setTeardownTimer(
      _startTeardownDeadline({
        child: options.child,
        timedOutError: timeoutError,
        teardownMs: options.teardownMs,
        settleReject: options.gate.settleReject,
      }),
    );
  };
}

/** Spawns the observed driver process with stdin, RPC, signal, and timeout. */
export function runObservedChild(
  options: Readonly<RunChildOptions>,
): Promise<RunChildResult> {
  return new Promise((resolvePromise, reject) => {
    const teardownMs =
      options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_DEADLINE_MS;
    const gate = _createSettlementGate(resolvePromise, reject);
    let timedOutError: Error | undefined;
    const child = _spawnObservedProcess(options);
    const output = { stdout: "", stderr: "" };
    const rpcResponses: Array<Record<string, unknown>> = [];
    const rpcDriver = _wireChildIo(child, options, rpcResponses, output);
    const onTimeout = _createTimeoutHandler({
      child,
      teardownMs,
      gate,
      onRecorded: (error) => {
        timedOutError = error;
      },
    });
    const timers = _attachChildTimers(
      child,
      options,
      () => {
        rpcDriver?.cleanup();
      },
      onTimeout,
    );
    _bindChildLifecycle({
      child,
      options,
      output,
      rpcResponses,
      timers,
      teardownMs,
      getTimedOutError: () => {
        return timedOutError;
      },
      settleResolve: gate.settleResolve,
      settleReject: gate.settleReject,
    });
  });
}
