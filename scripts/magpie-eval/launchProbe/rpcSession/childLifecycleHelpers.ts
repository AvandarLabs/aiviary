import type { ChildProcess } from "node:child_process";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../../shared/processGroupUtils/processGroupUtils.ts";
import { RPC_RESPONSE_SCHEMA } from "../probeSchemas.ts";
import type { RunChildOptions, RunChildResult } from "../probeTypes.ts";
import { didPtyForwardSignal } from "./childReadySignalHelpers.ts";
import type { ChildTimerControls } from "./childReadySignalHelpers.ts";

type RpcSessionState = {
  lineBuffer: string;
  sentIndex: number;
  receivedForCurrent: boolean;
  isClosed: boolean;
  activeTimer: ReturnType<typeof setTimeout> | undefined;
};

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

type StartTeardownDeadlineOptions = {
  child: ChildProcess;
  timedOutError: Error;
  teardownMs: number;
  settleReject: (error: Error) => void;
};

/** Options passed to `bindChildLifecycle` from `runObservedChild`. */
export type BindChildLifecycleOptions = {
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

/** Single-fire settlement gate coordinating child close and timeout expiry. */
export type SettlementGate = {
  isSettled: () => boolean;
  setTeardownTimer: (timer: ReturnType<typeof setTimeout>) => void;
  settleResolve: (result: RunChildResult) => void;
  settleReject: (error: Error) => void;
};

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
  lines.forEach((line) => {
    const parsed = _parseRpcResponseLine(line);
    if (parsed !== undefined) {
      responses.push(parsed);
      if (!state.receivedForCurrent) {
        state.receivedForCurrent = true;
        schedule(50);
      }
    }
  });
}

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

/** Confirms process-group exit and builds the final `RunChildResult`. */
async function _finalizeClosedChild(
  params: Readonly<FinalizeClosedChildOptions>,
): Promise<RunChildResult> {
  const { child, options, timedOutError, teardownMs } = params;
  const groupExited = await ensureProcessGroupExited({
    child,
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
      (await didPtyForwardSignal({
        ackPath: options.ptySignalAckPath,
        signal: options.signal ?? "SIGTERM",
      })));
  return {
    exitCode: params.exitCode,
    signal: params.signal,
    signalDelivered,
    ...params.output,
    rpcResponses: params.rpcResponses,
  };
}

/** Forces stdio close and rejects if timed-out child fails to close in time. */
function _startTeardownDeadline(
  options: Readonly<StartTeardownDeadlineOptions>,
): ReturnType<typeof setTimeout> {
  const { child, timedOutError, teardownMs, settleReject } = options;
  return setTimeout(() => {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    void ensureProcessGroupExited({
      child,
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

/**
 * Attaches stdout/stderr capture and stdin/RPC wiring to an observed child.
 * Used by `runObservedChild` right after spawning.
 *
 * @param params Child handle, probe options, RPC response sink, and output bag.
 * @returns RPC cleanup handle when RPC commands are configured.
 */
export function wireChildIo(
  params: Readonly<{
    child: ChildProcess;
    options: Readonly<RunChildOptions>;
    rpcResponses: Array<Record<string, unknown>>;
    output: { stdout: string; stderr: string };
  }>,
): { cleanup: () => void } | undefined {
  const { child, options, rpcResponses, output } = params;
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

/**
 * Binds exit, error, and close handlers with one settlement path. Used by
 * `runObservedChild` to guarantee process-group reaping before settling.
 *
 * @param params Child handle, probe options, timer controls, and settlement
 * callbacks.
 */
export function bindChildLifecycle(
  params: Readonly<BindChildLifecycleOptions>,
): void {
  const { child, timers, teardownMs, settleResolve, settleReject } = params;
  child.once("exit", () => {
    timers.stopSignalTrigger();
  });
  child.once("error", (error) => {
    timers.cleanup();
    void ensureProcessGroupExited({
      child,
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

/**
 * Creates a single-fire promise settlement gate with teardown-timer cleanup.
 * Used by `runObservedChild` so close and teardown timeout never double-settle.
 *
 * @param options Promise resolve and reject callbacks.
 * @returns Settlement gate controls.
 */
export function createSettlementGate(
  options: Readonly<{
    resolvePromise: (result: RunChildResult) => void;
    reject: (error: Error) => void;
  }>,
): SettlementGate {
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
        options.resolvePromise(result);
      }
    },
    settleReject: (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(teardownTimer);
        options.reject(error);
      }
    },
  };
}

/**
 * Builds the timeout handler that signals `SIGKILL` to the child group and
 * arms the teardown deadline. Used by `runObservedChild`.
 *
 * @param options Child handle, teardown budget, settlement gate, and recorder.
 * @returns Single-fire timeout callback.
 */
export function createTimeoutHandler(
  options: Readonly<{
    child: ChildProcess;
    teardownMs: number;
    gate: SettlementGate;
    onRecorded: (error: Error) => void;
  }>,
): (timeoutError: Error) => void {
  let triggered = false;
  return (timeoutError) => {
    if (triggered || options.gate.isSettled()) {
      return;
    }
    triggered = true;
    options.onRecorded(timeoutError);
    signalProcessGroup({ child: options.child, signalName: "SIGKILL" });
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
