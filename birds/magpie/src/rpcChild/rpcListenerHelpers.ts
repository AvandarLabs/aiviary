import type { ProcessExitOutcome, RpcChildState } from "./rpcChild.types.ts";
import { RPC_CHILD_WORDING } from "./rpcChild.constants.ts";
import { consumeStdoutChunk, onStdoutEnd } from "./rpcFramingHelpers.ts";
import { failRpcChild, failStartupWithStderr } from "./rpcProcessHelpers.ts";
import { recordStartupStderrChunk } from "./rpcStderrHelpers.ts";

/** Wraps anything that is not an error in one. */
function _toError(rawError: unknown): Error {
  return rawError instanceof Error ? rawError : new Error(String(rawError));
}

/** Records terminal child exit or spawn error and fails active operations. */
function _onChildExitOutcome(
  options: Readonly<{ state: RpcChildState; outcome: ProcessExitOutcome }>,
): void {
  const { state, outcome } = options;
  if (state.exitOutcome !== undefined) {
    return;
  }
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  state.exitOutcome = outcome;
  state.resolveExit(outcome);
  if (outcome.spawnError !== undefined) {
    failRpcChild({
      state,
      error: new Error(
        `${title} RPC child process error: ${outcome.spawnError.message}`,
        { cause: outcome.spawnError },
      ),
      sendAbort: false,
    });
    return;
  }
  if (state.closingInitiated) {
    return;
  }
  const fallbackMessage = `${title} RPC child exited unexpectedly before readiness or settlement (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`;
  if (state.phase === "starting") {
    failStartupWithStderr({ state, fallbackMessage, sendAbort: false });
    return;
  }
  failRpcChild({ state, error: new Error(fallbackMessage), sendAbort: false });
}

/** Fails closed on unexpected child stdio stream errors outside shutdown. */
function _onChildStreamError(
  options: Readonly<{
    state: RpcChildState;
    streamName: "stdout" | "stderr";
    rawError: unknown;
  }>,
): void {
  const { state, streamName, rawError } = options;
  if (state.closingInitiated || state.phase === "closed") {
    return;
  }
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  const streamError = _toError(rawError);
  failRpcChild({
    state,
    error: new Error(
      `${title} RPC child ${streamName} stream error: ${streamError.message}`,
      { cause: streamError },
    ),
  });
}

/** Attaches stdout JSONL framing, stderr capture, and stream error handlers. */
function _attachStreamListeners(state: RpcChildState): void {
  const { stdin, stdout, stderr } = state.child;
  stdin?.on("error", () => {});
  stderr?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    recordStartupStderrChunk({ state, chunk: buffer });
  });
  stderr?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stderr", rawError });
  });
  stdout?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    consumeStdoutChunk({ state, chunk: buffer });
  });
  stdout?.on("end", () => {
    onStdoutEnd(state);
  });
  stdout?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stdout", rawError });
  });
}

/** Cancels the child once the caller's signal aborts, or if it already has. */
function _attachAbortSignal(state: RpcChildState): void {
  if (state.signal === undefined) {
    return;
  }
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  const onAbort = (): void => {
    failRpcChild({
      state,
      error: new Error(`${title} conversation was cancelled.`),
    });
  };
  if (state.signal.aborted) {
    onAbort();
    return;
  }
  state.onAbortSignal = onAbort;
  state.signal.addEventListener("abort", onAbort, { once: true });
}

/**
 * Connects a spawned child's streams, exit, and caller signal to `state`.
 *
 * The signal comes last: if it has already aborted, the child is cancelled
 * here, and its exit must already be observed.
 */
export function attachRpcChildListeners(state: RpcChildState): void {
  _attachStreamListeners(state);
  state.child.once("error", (rawError) => {
    _onChildExitOutcome({
      state,
      outcome: {
        code: undefined,
        signal: undefined,
        spawnError: _toError(rawError),
      },
    });
  });
  state.child.once("close", (rawCode, rawSignal) => {
    const code = typeof rawCode === "number" ? rawCode : undefined;
    const signal = typeof rawSignal === "string" ? rawSignal : undefined;
    _onChildExitOutcome({
      state,
      outcome: { code, signal, spawnError: undefined },
    });
  });
  _attachAbortSignal(state);
}
