import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import { READY_EVENT_SCHEMA, RPC_RESPONSE_SCHEMA } from "./probeSchemas.ts";
import type { RunChildOptions, RunChildResult } from "./probeTypes.ts";

const CHILD_READY_POLL_MS = 25;

/** Inline Python PTY driver used to exercise interactive TUI launches. */
export const PTY_DRIVER = `
import os, pty, select, signal, subprocess, sys, time
argv = sys.argv[1:]
master, slave = pty.openpty()
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
def forward(signum, _frame):
    if proc.poll() is None:
        proc.send_signal(signum)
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

/** Returns true when `logText` contains a `child` observer `ready` record. */
function _hasChildReadyEvent(logText: string): boolean {
  return logText.split("\n").some((rawLine) => {
    const line = rawLine.trim();
    if (line === "") {
      return false;
    }
    try {
      const checked = READY_EVENT_SCHEMA.safeParse(JSON.parse(line));
      return checked.success && checked.data.role === "child";
    } catch {
      return false;
    }
  });
}

/** Triggers `child.kill(signal)` once the child observer logs `ready`. */
function _scheduleChildReadySignal(
  child: ChildProcess,
  logPath: string,
  signal: NodeJS.Signals,
  delayAfterReadyMs: number,
): () => void {
  let stopped = false;
  let polling = false;
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  const sendSignal = (): void => {
    if (!stopped) {
      child.kill(signal);
    }
  };
  const pollTimer = setInterval(() => {
    if (stopped || polling) {
      return;
    }
    polling = true;
    void readFile(logPath, "utf8")
      .then((text) => {
        if (stopped || !_hasChildReadyEvent(text)) {
          return;
        }
        clearInterval(pollTimer);
        if (delayAfterReadyMs > 0) {
          delayTimer = setTimeout(sendSignal, delayAfterReadyMs);
          delayTimer.unref();
          return;
        }
        sendSignal();
      })
      .catch(() => {})
      .finally(() => {
        polling = false;
      });
  }, CHILD_READY_POLL_MS);
  pollTimer.unref();
  return () => {
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(delayTimer);
  };
}

/** Attaches signal and timeout timers to an observed child process. */
function _attachChildTimers(
  child: ChildProcess,
  options: Readonly<RunChildOptions>,
  onCleanup: () => void,
  onTimeout: (error: Error) => void,
): () => void {
  const signal = options.signal ?? "SIGTERM";
  let cancelSignalTrigger: () => void = () => {};
  if (options.signalWhenChildReady === true && options.logPath !== undefined) {
    cancelSignalTrigger = _scheduleChildReadySignal(
      child,
      options.logPath,
      signal,
      options.signalAfterMs ?? 0,
    );
  } else if (options.signalAfterMs !== undefined) {
    const signalTimer = setTimeout(() => {
      child.kill(signal);
    }, options.signalAfterMs);
    cancelSignalTrigger = () => {
      clearTimeout(signalTimer);
    };
  }
  const cleanup = (): void => {
    cancelSignalTrigger();
    clearTimeout(timeoutTimer);
    onCleanup();
  };
  const timeoutTimer = setTimeout(() => {
    cleanup();
    signalProcessGroup(child, "SIGKILL");
    onTimeout(new Error(`probeLaunch timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);
  return cleanup;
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

/** Spawns the observed driver process with stdin, RPC, signal, and timeout. */
export function runObservedChild(
  options: Readonly<RunChildOptions>,
): Promise<RunChildResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    const output = { stdout: "", stderr: "" };
    const rpcResponses: Array<Record<string, unknown>> = [];
    const rpcDriver = _wireChildIo(child, options, rpcResponses, output);
    const cleanup = _attachChildTimers(
      child,
      options,
      () => {
        rpcDriver?.cleanup();
      },
      reject,
    );
    child.on("error", (error) => {
      cleanup();
      void ensureProcessGroupExited(child, { forceImmediateKill: true }).then(
        () => {
          reject(error);
        },
      );
    });
    child.on("close", (exitCode, signal) => {
      cleanup();
      void ensureProcessGroupExited(child).then(() => {
        resolvePromise({ exitCode, signal, ...output, rpcResponses });
      });
    });
  });
}
