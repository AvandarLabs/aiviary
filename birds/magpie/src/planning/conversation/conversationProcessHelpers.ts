import type {
  ConversationState,
  ProcessExitOutcome,
} from "./conversation.types.ts";
import {
  clearStartupStderr,
  drainStartupStderr,
  extractStartupRefusalDiagnostic,
  recordStartupStderrChunk,
} from "./conversationStderrHelpers.ts";

/** Default POSIX process-group signaler ignoring `ESRCH`. */
export function defaultKillProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
    ) {
      return;
    }
    throw error;
  }
}

/** Sends `signal` to the owned POSIX process group or falls back to `kill`. */
function _signalOwnedChild(
  state: Readonly<ConversationState>,
  signal: NodeJS.Signals,
): void {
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
function _detachAbortSignal(state: ConversationState): void {
  if (state.signal !== undefined && state.onAbortSignal !== undefined) {
    state.signal.removeEventListener("abort", state.onAbortSignal);
    state.onAbortSignal = undefined;
  }
}

/** Safely writes one JSONL command (`prompt` or `abort`) to child stdin. */
export function writeJsonLineSafely(
  options: Readonly<{
    state: Readonly<ConversationState>;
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
function _sendAbortCommand(state: ConversationState): void {
  if (state.exitOutcome !== undefined) {
    return;
  }
  state.abortCounter += 1;
  const abortId = `plan-abort-${state.abortCounter}`;
  state.abortCommandIds.add(abortId);
  writeJsonLineSafely({ state, payload: { id: abortId, type: "abort" } });
}

/** Awaits child exit while escalating `SIGTERM` then `SIGKILL` on stall. */
async function _awaitReapWithEscalation(
  state: ConversationState,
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
    _signalOwnedChild(state, "SIGTERM");
    killTimer = setTimeout(() => {
      if (state.exitOutcome !== undefined) {
        return;
      }
      _signalOwnedChild(state, "SIGKILL");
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

/** Ends stdin, drains pipes, escalates SIGTERM->SIGKILL, and awaits reap. */
export function teardownAndReap(
  params: Readonly<{
    state: ConversationState;
    sendAbort: boolean;
  }>,
): Promise<ProcessExitOutcome> {
  const { state, sendAbort } = params;
  if (sendAbort && state.teardownPromise === undefined) {
    _sendAbortCommand(state);
  }
  if (state.teardownPromise !== undefined) {
    return state.teardownPromise;
  }
  state.closingInitiated = true;
  if (state.startup?.timer !== undefined) {
    clearTimeout(state.startup.timer);
    state.startup.timer = undefined;
  }
  if (state.activePrompt?.timer !== undefined) {
    clearTimeout(state.activePrompt.timer);
    state.activePrompt.timer = undefined;
  }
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

/** Reaps an early-exiting child, drains startup stderr, and rejects startup. */
export function failStartupWithStderr(
  options: Readonly<{
    state: ConversationState;
    fallbackMessage: string;
    sendAbort: boolean;
  }>,
): void {
  const { state, fallbackMessage, sendAbort } = options;
  if (state.phase !== "starting" || state.startup === undefined) {
    return;
  }
  const startup = state.startup;
  state.startup = undefined;
  state.phase = "closed";
  state.failedByOperation = true;
  void teardownAndReap({ state, sendAbort }).finally(() => {
    const rawStderr = drainStartupStderr(state);
    const refusal = extractStartupRefusalDiagnostic(rawStderr);
    startup.reject(new Error(refusal ?? fallbackMessage));
  });
}

/** Tears down and reaps the child before rejecting the active operation. */
export function failConversation(
  params: Readonly<{
    state: ConversationState;
    error: Error;
    sendAbort?: boolean;
  }>,
): void {
  const { state, error, sendAbort = true } = params;
  if (state.phase === "starting" && state.startup !== undefined) {
    const startup = state.startup;
    state.startup = undefined;
    state.phase = "closed";
    state.failedByOperation = true;
    clearStartupStderr(state);
    void teardownAndReap({ state, sendAbort }).finally(() => {
      startup.reject(error);
    });
    return;
  }
  if (state.phase === "prompting" && state.activePrompt !== undefined) {
    const activePrompt = state.activePrompt;
    state.activePrompt = undefined;
    state.phase = "closed";
    state.failedByOperation = true;
    void teardownAndReap({ state, sendAbort }).finally(() => {
      activePrompt.reject(error);
    });
    return;
  }
  if (state.phase === "idle") {
    state.idleFailure ??= error;
    state.phase = "closed";
    void teardownAndReap({ state, sendAbort });
  }
}

/** Records terminal child exit or spawn error and fails active operations. */
function _onChildExitOutcome(
  options: Readonly<{
    state: ConversationState;
    outcome: ProcessExitOutcome;
    resolveExit: (outcome: ProcessExitOutcome) => void;
  }>,
): void {
  const { state, outcome, resolveExit } = options;
  if (state.exitOutcome !== undefined) {
    return;
  }
  state.exitOutcome = outcome;
  resolveExit(outcome);
  if (outcome.spawnError !== undefined) {
    failConversation({
      state,
      error: new Error(
        `Planning RPC child process error: ${outcome.spawnError.message}`,
        { cause: outcome.spawnError },
      ),
      sendAbort: false,
    });
    return;
  }
  if (!state.closingInitiated) {
    const fallbackMessage = `Planning RPC child exited unexpectedly before readiness or settlement (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`;
    if (state.phase === "starting") {
      failStartupWithStderr({
        state,
        fallbackMessage,
        sendAbort: false,
      });
      return;
    }
    failConversation({
      state,
      error: new Error(fallbackMessage),
      sendAbort: false,
    });
  }
}

/** Fails closed on unexpected child stdio stream errors outside shutdown. */
function _onChildStreamError(
  options: Readonly<{
    state: ConversationState;
    streamName: "stdout" | "stderr";
    rawError: unknown;
  }>,
): void {
  const { state, streamName, rawError } = options;
  if (state.closingInitiated || state.phase === "closed") {
    return;
  }
  const streamError =
    rawError instanceof Error ? rawError : new Error(String(rawError));
  failConversation({
    state,
    error: new Error(
      `Planning RPC child ${streamName} stream error: ${streamError.message}`,
      { cause: streamError },
    ),
  });
}

type AttachProcessListenersOptions = {
  state: ConversationState;
  resolveExit: (outcome: ProcessExitOutcome) => void;
  onStdoutChunk: (
    options: Readonly<{ state: ConversationState; chunk: Buffer }>,
  ) => void;
  onStdoutEnd: (state: ConversationState) => void;
};

/** Attaches stdout JSONL framing, stderr draining, and exit/error listeners. */
export function attachProcessListeners(
  options: Readonly<AttachProcessListenersOptions>,
): void {
  const { state, resolveExit, onStdoutChunk, onStdoutEnd } = options;
  state.child.stdin?.on("error", () => {});
  state.child.stderr?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    recordStartupStderrChunk({ state, chunk: buffer });
  });
  state.child.stderr?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stderr", rawError });
  });
  state.child.stdout?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    onStdoutChunk({ state, chunk: buffer });
  });
  state.child.stdout?.on("end", () => {
    onStdoutEnd(state);
  });
  state.child.stdout?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stdout", rawError });
  });
  state.child.once("error", (rawError) => {
    const spawnError =
      rawError instanceof Error ? rawError : new Error(String(rawError));
    _onChildExitOutcome({
      state,
      outcome: { code: undefined, signal: undefined, spawnError },
      resolveExit,
    });
  });
  state.child.once("close", (rawCode, rawSignal) => {
    const code = typeof rawCode === "number" ? rawCode : undefined;
    const signal = typeof rawSignal === "string" ? rawSignal : undefined;
    _onChildExitOutcome({
      state,
      outcome: { code, signal, spawnError: undefined },
      resolveExit,
    });
  });
}
