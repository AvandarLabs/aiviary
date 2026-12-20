import type { ChildProcess } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { READY_EVENT_SCHEMA } from "../probeSchemas.ts";
import type { RunChildOptions } from "../probeTypes.ts";

const CHILD_READY_POLL_MS = 25;

type ReadyReadState = {
  offset: number;
  remainder: string;
  decoder: TextDecoder;
};

type ChildReadySignalOptions = {
  child: ChildProcess;
  watchPath: string;
  signal: NodeJS.Signals;
  delayAfterReadyMs: number;
  expectedChildSuffix?: string;
  onDelivered: () => void;
};

type PollChildReadyTickOptions = {
  signalOptions: Readonly<ChildReadySignalOptions>;
  readState: ReadyReadState;
  isStopped: () => boolean;
  onReady: () => void;
  onDone: () => void;
};

/** Controls returned by `attachChildTimers` for signal and timeout cleanup. */
export type ChildTimerControls = {
  stopSignalTrigger: () => void;
  cleanup: () => void;
  wasSignalDelivered: () => boolean;
};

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

/** Incrementally scans new bytes appended to `watchPath` for child ready. */
async function _pollIncrementalReady(
  options: Readonly<{
    watchPath: string;
    state: ReadyReadState;
    expectedChildSuffix: string | undefined;
  }>,
): Promise<boolean> {
  const { watchPath, state, expectedChildSuffix } = options;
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

/** Runs one incremental poll tick and arms signal delivery once ready. */
function _pollChildReadyTick(
  options: Readonly<PollChildReadyTickOptions>,
): void {
  void _pollIncrementalReady({
    watchPath: options.signalOptions.watchPath,
    state: options.readState,
    expectedChildSuffix: options.signalOptions.expectedChildSuffix,
  })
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

/** Configures gated or timed signal delivery and returns its cancel fn. */
function _startSignalTrigger(
  params: Readonly<{
    child: ChildProcess;
    options: Readonly<RunChildOptions>;
    signal: NodeJS.Signals;
    onDelivered: () => void;
  }>,
): () => void {
  const { child, options, signal, onDelivered } = params;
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

/**
 * Attaches signal delivery and overall timeout timers to an observed child.
 * Used by `runObservedChild` to enforce probe deadlines and readiness-gated
 * signal tests.
 *
 * @param params Child handle, probe options, cleanup hook, and timeout hook.
 * @returns Controls to stop signal delivery, clear timers, and query delivery.
 */
export function attachChildTimers(
  params: Readonly<{
    child: ChildProcess;
    options: Readonly<RunChildOptions>;
    onCleanup: () => void;
    onTimeout: (error: Error) => void;
  }>,
): ChildTimerControls {
  const { child, options, onCleanup, onTimeout } = params;
  const signal = options.signal ?? "SIGTERM";
  let signalDelivered = false;
  const cancelSignalTrigger = _startSignalTrigger({
    child,
    options,
    signal,
    onDelivered: () => {
      signalDelivered = true;
    },
  });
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

/**
 * Checks whether the PTY driver recorded forwarding `signal` to the wrapper.
 * Used during child close finalization in `childLifecycleHelpers`.
 *
 * @param options PTY signal ack file path and expected POSIX signal.
 * @returns `true` iff the recorded signal number matches `signal`.
 */
export async function didPtyForwardSignal(
  options: Readonly<{ ackPath: string; signal: NodeJS.Signals }>,
): Promise<boolean> {
  const expected = osConstants.signals[options.signal];
  if (expected === undefined) {
    return false;
  }
  const rawAckContent = await readFile(options.ackPath, "utf8").catch(() => {
    return "";
  });
  return Number.parseInt(rawAckContent.trim(), 10) === expected;
}
