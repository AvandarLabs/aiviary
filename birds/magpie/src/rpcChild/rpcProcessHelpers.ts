import { getErrnoCodeFromError } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { ProcessExitOutcome, RpcChildState } from "./rpcChild.types.ts";
import { RPC_CHILD_WORDING } from "./rpcChild.constants.ts";
import {
  clearStartupStderr,
  drainStartupStderr,
  extractStartupRefusalDiagnostic,
} from "./rpcStderrHelpers.ts";

/** Default POSIX process-group signaler ignoring `ESRCH`. */
export function defaultKillProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ESRCH") {
      return;
    }
    throw error;
  }
}

/** Sends `signal` to the owned POSIX process group or falls back to `kill`. */
function _signalOwnedChild(
  options: Readonly<{ state: Readonly<RpcChildState>; signal: NodeJS.Signals }>,
): void {
  const { state, signal } = options;
  const pid = state.child.pid;
  if (state.isDetached && pid !== undefined && pid > 0) {
    try {
      state.killProcessGroup(pid, signal);
      return;
    } catch {
      // Fall back to direct child signaling if group signaling fails.
    }
  }
  try {
    state.child.kill(signal);
  } catch {
    // Ignore errors when the process has already terminated.
  }
}

/** Detaches the caller's `AbortSignal` listener when no longer needed. */
function _detachAbortSignal(state: RpcChildState): void {
  if (state.signal !== undefined && state.onAbortSignal !== undefined) {
    state.signal.removeEventListener("abort", state.onAbortSignal);
    state.onAbortSignal = undefined;
  }
}

/** Safely writes one JSONL command (`prompt` or `abort`) to child stdin. */
export function writeJsonLineSafely(
  options: Readonly<{
    state: Readonly<RpcChildState>;
    payload: Readonly<Record<string, unknown>>;
  }>,
): boolean {
  const { state, payload } = options;
  const stdin = state.child.stdin;
  if (stdin === null || stdin.destroyed || stdin.writableEnded) {
    return false;
  }
  try {
    stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Sends one cancellation `abort` RPC command if child stdin is open. */
function _sendAbortCommand(state: RpcChildState): void {
  if (state.exitOutcome !== undefined) {
    return;
  }
  state.abortCounter += 1;
  const { commandIdPrefix } = RPC_CHILD_WORDING[state.hooks.label];
  const abortId = `${commandIdPrefix}-abort-${state.abortCounter}`;
  state.abortCommandIds.add(abortId);
  writeJsonLineSafely({ state, payload: { id: abortId, type: "abort" } });
}

/** Disarms the deadline of the pending startup or prompt, if there is one. */
export function clearRpcChildDeadline(state: RpcChildState): void {
  clearTimeout(state.deadlineTimer);
  state.deadlineTimer = undefined;
}

/** Arms the one deadline of the pending startup or prompt. */
export function armRpcChildDeadline(
  options: Readonly<{
    state: RpcChildState;
    timeoutMs: number;
    onExpired: () => void;
  }>,
): void {
  const { state, timeoutMs, onExpired } = options;
  clearRpcChildDeadline(state);
  state.deadlineTimer = setTimeout(onExpired, timeoutMs);
  state.deadlineTimer.unref?.();
}

/** Awaits child exit while escalating `SIGTERM` then `SIGKILL` on stall. */
async function _awaitReapWithEscalation(
  state: RpcChildState,
): Promise<ProcessExitOutcome> {
  if (state.exitOutcome !== undefined) {
    _detachAbortSignal(state);
    return state.exitOutcome;
  }
  let killTimer: NodeJS.Timeout | undefined;
  const termTimer = setTimeout(() => {
    if (state.exitOutcome !== undefined) {
      return;
    }
    state.escalatedToSignal = true;
    _signalOwnedChild({ state, signal: "SIGTERM" });
    killTimer = setTimeout(() => {
      if (state.exitOutcome !== undefined) {
        return;
      }
      _signalOwnedChild({ state, signal: "SIGKILL" });
      state.child.stdin?.destroy();
      state.child.stdout?.destroy();
      state.child.stderr?.destroy();
    }, state.timeouts.killGraceMs);
    killTimer.unref?.();
  }, state.timeouts.shutdownGraceMs);
  termTimer.unref?.();
  try {
    return await state.exitPromise;
  } finally {
    clearTimeout(termTimer);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
    _detachAbortSignal(state);
  }
}

/**
 * Closes `state`, ends stdin, escalates SIGTERM->SIGKILL, and awaits reap.
 *
 * This is the ordinary shutdown: later events and cancellation are ignored
 * and `onFailure` is not called. While a startup or prompt is still pending,
 * use `failRpcChild` instead, so that the workflow can reject it.
 */
export function teardownAndReap(
  options: Readonly<{
    state: RpcChildState;
    sendAbort: boolean;
  }>,
): Promise<ProcessExitOutcome> {
  const { state, sendAbort } = options;
  state.phase = "closed";
  if (sendAbort && state.teardownPromise === undefined) {
    _sendAbortCommand(state);
  }
  if (state.teardownPromise !== undefined) {
    return state.teardownPromise;
  }
  state.closingInitiated = true;
  clearRpcChildDeadline(state);
  try {
    state.child.stdin?.end();
  } catch {
    // Ignore broken stdin pipe during teardown.
  }
  state.child.stdout?.resume();
  state.child.stderr?.resume();
  state.teardownPromise = _awaitReapWithEscalation(state);
  return state.teardownPromise;
}

/**
 * Fails startup with the refusal the child printed, or `fallbackMessage`.
 *
 * Stderr is read only after the child has exited, because its last chunk can
 * arrive after stdout has already closed.
 */
export function failStartupWithStderr(
  options: Readonly<{
    state: RpcChildState;
    fallbackMessage: string;
    sendAbort: boolean;
  }>,
): void {
  const { state, fallbackMessage, sendAbort } = options;
  if (state.phase !== "starting") {
    return;
  }
  state.failedByOperation = true;
  void teardownAndReap({ state, sendAbort }).finally(() => {
    const refusal = extractStartupRefusalDiagnostic({
      label: state.hooks.label,
      rawStderr: drainStartupStderr(state),
    });
    state.hooks.onFailure(new Error(refusal ?? fallbackMessage));
  });
}

/**
 * Closes the child once and reports `error` after it has exited.
 *
 * A failure while idle has no operation to reject, so it is also kept in
 * `idleFailure` right away for the next prompt or close to report.
 */
export function failRpcChild(
  options: Readonly<{
    state: RpcChildState;
    error: Error;
    sendAbort?: boolean;
  }>,
): void {
  const { state, error, sendAbort = true } = options;
  if (state.phase === "closed") {
    return;
  }
  if (state.phase === "idle") {
    state.idleFailure = error;
  } else {
    state.failedByOperation = true;
  }
  clearStartupStderr(state);
  void teardownAndReap({ state, sendAbort }).finally(() => {
    state.hooks.onFailure(error);
  });
}
