import {
  isPlainRecord,
  isWellFormedUtf16,
} from "../planning/sharedHelpers/jsonObjectHelpers.ts";
import { RPC_CHILD_WORDING } from "./rpcChild.constants.ts";
import type { RpcChildState } from "./rpcChild.types.ts";
import {
  armRpcChildDeadline,
  clearRpcChildDeadline,
  failRpcChild,
  failStartupWithStderr,
  teardownAndReap,
  writeJsonLineSafely,
} from "./rpcProcessHelpers.ts";
import { clearStartupStderr } from "./rpcStderrHelpers.ts";

/** Pending startup readiness promise. */
export type StartupState = {
  resolve: () => void;
  reject: (error: Error) => void;
};

/** Process state plus what every conversation with a child tracks. */
export type RpcConversationState = RpcChildState & {
  sawRuntimeStartupStatus: boolean;
  startup: StartupState | undefined;
  closePromise: Promise<void> | undefined;
};

/** What a child's `response` line means for the prompt that is running. */
export type PromptResponseResult =
  | { kind: "ignored" }
  | { kind: "accepted" }
  | { kind: "failed"; reason: string };

/** Arms the startup deadline and returns the readiness promise. */
export function awaitRpcReadiness(state: RpcConversationState): Promise<void> {
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  const { startupTimeoutMs } = state.timeouts;
  armRpcChildDeadline({
    state,
    timeoutMs: startupTimeoutMs,
    onExpired: () => {
      failStartupWithStderr({
        state,
        fallbackMessage: `${title} RPC child timed out waiting for readiness after ${startupTimeoutMs} ms.`,
        sendAbort: true,
      });
    },
  });
  return new Promise<void>((resolve, reject) => {
    state.startup = { resolve, reject };
  });
}

/** Moves a child whose ready status was accepted from startup to idle. */
export function completeRpcStartup(state: RpcConversationState): void {
  const { startup } = state;
  if (startup === undefined) {
    return;
  }
  clearRpcChildDeadline(state);
  state.startup = undefined;
  state.phase = "idle";
  clearStartupStderr(state);
  startup.resolve();
}

/** Tracks `magpie-runtime` progression and fails on latched blocks. */
export function onRpcRuntimeStatus(
  options: Readonly<{ state: RpcConversationState; statusText: unknown }>,
): void {
  const { state, statusText } = options;
  if (typeof statusText !== "string") {
    return;
  }
  if (statusText.startsWith("ready ·") || statusText.startsWith("waiting ·")) {
    state.sawRuntimeStartupStatus = true;
    return;
  }
  if (!statusText.startsWith("blocked ·")) {
    return;
  }
  if (state.phase === "starting" && !state.sawRuntimeStartupStatus) {
    state.sawRuntimeStartupStatus = true;
    return;
  }
  const fallbackMessage = `Magpie ${state.hooks.label} runtime preflight or session blocked: ${statusText}`;
  if (state.phase === "starting") {
    failStartupWithStderr({ state, fallbackMessage, sendAbort: true });
    return;
  }
  failRpcChild({ state, error: new Error(fallbackMessage) });
}

/** Finds why `message` cannot be sent now, or returns `undefined`. */
export function findPromptProblem(
  options: Readonly<{ state: RpcConversationState; message: string }>,
): Error | undefined {
  const { state, message } = options;
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  if (
    typeof message !== "string" ||
    message.trim().length === 0 ||
    !isWellFormedUtf16(message)
  ) {
    return new Error(`${title} prompt message must be nonblank valid Unicode.`);
  }
  if (state.idleFailure !== undefined) {
    return state.idleFailure;
  }
  if (state.phase === "prompting") {
    return new Error(
      `${title} conversation allows only one active prompt at a time.`,
    );
  }
  if (state.phase !== "idle") {
    return new Error(
      `${title} conversation is closed and cannot accept prompts.`,
    );
  }
  if (state.signal?.aborted) {
    const cancelError = new Error(`${title} conversation was cancelled.`);
    failRpcChild({ state, error: cancelError });
    return cancelError;
  }
  return undefined;
}

/**
 * Sends one prompt and fails the child when it does not settle in time.
 *
 * The caller first records the prompt as active, because a failure to write
 * rejects it.
 */
export function sendRpcPrompt(
  options: Readonly<{
    state: RpcConversationState;
    ordinal: number;
    commandId: string;
    message: string;
  }>,
): void {
  const { state, ordinal, commandId, message } = options;
  const { label } = state.hooks;
  const { title } = RPC_CHILD_WORDING[label];
  const { promptTimeoutMs } = state.timeouts;
  state.phase = "prompting";
  armRpcChildDeadline({
    state,
    timeoutMs: promptTimeoutMs,
    onExpired: () => {
      failRpcChild({
        state,
        error: new Error(
          `${title} prompt ${ordinal} timed out after ${promptTimeoutMs} ms.`,
        ),
      });
    },
  });
  if (
    !writeJsonLineSafely({
      state,
      payload: { id: commandId, type: "prompt", message },
    })
  ) {
    failRpcChild({
      state,
      error: new Error(`Failed to write prompt to ${label} RPC child stdin.`),
      sendAbort: false,
    });
  }
}

type CheckPromptResponseOptions = {
  state: RpcConversationState;
  event: Readonly<Record<string, unknown>>;
  /** The running prompt, or `undefined` while none runs. */
  activePrompt: { commandId: string; responseReceived: boolean } | undefined;
  expectedDisposition: "started" | "handled";
};

/** Finds what is wrong with a response, or returns `undefined`. */
function _findResponseProblem(
  options: Readonly<CheckPromptResponseOptions>,
): string | undefined {
  const { state, event, activePrompt, expectedDisposition } = options;
  const { label } = state.hooks;
  const { title } = RPC_CHILD_WORDING[label];
  if (event["command"] === "parse" && event["success"] === false) {
    return `${title} RPC child reported a protocol parse fault.`;
  }
  if (activePrompt === undefined) {
    return "Received unexpected RPC response while no prompt was active.";
  }
  if (event["id"] !== activePrompt.commandId || event["command"] !== "prompt") {
    return "Received mismatched RPC command response during prompt.";
  }
  if (activePrompt.responseReceived) {
    return `Received duplicate RPC response for active ${label} prompt.`;
  }
  if (event["success"] !== true) {
    const errorMessage =
      typeof event["error"] === "string"
        ? event["error"]
        : "Prompt preflight failed.";
    return `${title} prompt rejected: ${errorMessage}`;
  }
  const data = event["data"];
  const disposition = isPlainRecord(data) ? data["disposition"] : undefined;
  return disposition === expectedDisposition
    ? undefined
    : `${title} prompt was not ${expectedDisposition} (disposition=${String(disposition)}).`;
}

/** Validates an incoming RPC `response` line against the active prompt. */
export function checkPromptResponse(
  options: Readonly<CheckPromptResponseOptions>,
): PromptResponseResult {
  const { state, event } = options;
  const { id, command } = event;
  if (
    command === "abort" &&
    typeof id === "string" &&
    state.abortCommandIds.has(id)
  ) {
    return { kind: "ignored" };
  }
  const reason = _findResponseProblem(options);
  return reason === undefined
    ? { kind: "accepted" }
    : { kind: "failed", reason };
}

/** Shuts the child down and rejects a failure or an abnormal exit. */
async function _closeOnce(state: RpcConversationState): Promise<void> {
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  if (state.phase === "prompting") {
    failRpcChild({
      state,
      error: new Error(`${title} conversation closed before prompt settled.`),
    });
  }
  if (state.failedByOperation) {
    await teardownAndReap({ state, sendAbort: false });
    return;
  }
  if (state.idleFailure !== undefined) {
    await teardownAndReap({ state, sendAbort: true });
    throw state.idleFailure;
  }
  const outcome = await teardownAndReap({ state, sendAbort: false });
  if (outcome.spawnError !== undefined) {
    throw new Error(`${title} RPC child process errored during shutdown.`, {
      cause: outcome.spawnError,
    });
  }
  if (
    state.escalatedToSignal ||
    outcome.signal !== undefined ||
    outcome.code !== 0
  ) {
    throw new Error(
      `${title} RPC child exited abnormally (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`,
    );
  }
}

/** Closes a conversation idempotently and rejects bad exits. */
export function closeRpcConversation(
  state: RpcConversationState,
): Promise<void> {
  state.closePromise ??= _closeOnce(state);
  return state.closePromise;
}
