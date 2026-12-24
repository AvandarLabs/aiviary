import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  createRpcChildState,
  createRpcChildTimeouts,
} from "../../rpcChild/createRpcChildState.ts";
import type {
  ConversationChildProcess,
  ConversationTimeouts,
} from "../../rpcChild/rpcChild.types.ts";
import { attachRpcChildListeners } from "../../rpcChild/rpcListenerHelpers.ts";
import {
  armRpcChildDeadline,
  failRpcChild,
  failStartupWithStderr,
  teardownAndReap,
  writeJsonLineSafely,
} from "../../rpcChild/rpcProcessHelpers.ts";
import { createVisibleReadTracker } from "../citations/citationsHelpers.ts";
import { PLAN_CORRELATION_PATTERN } from "../readPolicy/readPolicyArgvHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  ActivePromptState,
  Conversation,
  ConversationPromptResult,
  ConversationState,
  OpenConversationOptions,
} from "./conversation.types.ts";
import { dispatchRpcEvent } from "./dispatchRpcEvent.ts";
import { spawnPlanningChildProcess } from "./spawnPlanningChildProcess.ts";

export type {
  Conversation,
  ConversationChildProcess,
  ConversationPromptResult,
  ConversationSpawnFn,
  ConversationSpawnOptions,
  OpenConversationOptions,
} from "./conversation.types.ts";

type CreateConversationStateOptions = {
  openOptions: Readonly<OpenConversationOptions>;
  correlation: string;
  child: ConversationChildProcess;
  isDetached: boolean;
  timeouts: ConversationTimeouts;
};

type CreateActivePromptStateOptions = {
  ordinal: number;
  commandId: string;
  resolve: (result: ConversationPromptResult) => void;
  reject: (error: Error) => void;
};

/** Validates required `openConversation` path, runId, and signal inputs. */
function _assertValidOpenInputs(
  options: Readonly<OpenConversationOptions>,
): void {
  if (options.signal?.aborted) {
    throw new Error("Planning conversation was cancelled before launch.");
  }
  if (
    typeof options.entry !== "string" ||
    options.entry.trim() === "" ||
    options.entry.includes("\0") ||
    !isAbsolute(options.entry)
  ) {
    throw new Error(
      "Planning conversation entry must be a clean absolute path.",
    );
  }
  if (
    !isAbsolute(options.scope.cwd) ||
    options.scope.cwd.includes("\0") ||
    !isAbsolute(options.scope.birdHome) ||
    options.scope.birdHome.includes("\0")
  ) {
    throw new Error(
      "Planning conversation scope requires canonical cwd and birdHome.",
    );
  }
  if (!PLAN_RUN_ID_PATTERN.test(options.runId)) {
    throw new Error("Planning conversation runId must be 32 lowercase hex.");
  }
}

/** Checks preconditions before sending a serial prompt on `state`. */
function _validatePromptPreconditions(
  state: ConversationState,
  message: string,
): Error | undefined {
  if (
    typeof message !== "string" ||
    message.trim().length === 0 ||
    !isWellFormedUtf16(message)
  ) {
    return new Error("Planning prompt message must be nonblank valid Unicode.");
  }
  if (state.idleFailure !== undefined) {
    return state.idleFailure;
  }
  if (state.phase === "prompting") {
    return new Error(
      "Planning conversation allows only one active prompt at a time.",
    );
  }
  if (state.phase !== "idle") {
    return new Error(
      "Planning conversation is closed and cannot accept prompts.",
    );
  }
  if (state.signal?.aborted) {
    const cancelError = new Error("Planning conversation was cancelled.");
    failRpcChild({ state, error: cancelError });
    return cancelError;
  }
  return undefined;
}

/** Creates fresh per-prompt mutable tracking state. */
function _createActivePromptState(
  options: Readonly<CreateActivePromptStateOptions>,
): ActivePromptState {
  return {
    ordinal: options.ordinal,
    commandId: options.commandId,
    responseReceived: false,
    started: false,
    candidateText: undefined,
    candidateError: undefined,
    settledStatusVerified: false,
    settledStatusInvalid: false,
    settledStatusCount: 0,
    readTracker: createVisibleReadTracker(),
    resolve: options.resolve,
    reject: options.reject,
  };
}

/** Fails the conversation when prompt `ordinal` does not settle in time. */
function _armPromptDeadline(state: ConversationState, ordinal: number): void {
  const { promptTimeoutMs } = state.timeouts;
  armRpcChildDeadline({
    state,
    timeoutMs: promptTimeoutMs,
    onExpired: () => {
      failRpcChild({
        state,
        error: new Error(
          `Planning prompt ${ordinal} timed out after ${promptTimeoutMs} ms.`,
        ),
      });
    },
  });
}

/** Sends one serial planning prompt and awaits authenticated settlement. */
async function _sendPlanningPrompt(
  state: ConversationState,
  message: string,
): Promise<ConversationPromptResult> {
  const preError = _validatePromptPreconditions(state, message);
  if (preError !== undefined) {
    if (state.teardownPromise !== undefined) {
      await state.teardownPromise;
    }
    throw preError;
  }
  state.promptOrdinal += 1;
  const ordinal = state.promptOrdinal;
  const commandId = `plan-prompt-${ordinal}`;
  return new Promise<ConversationPromptResult>((resolve, reject) => {
    state.activePrompt = _createActivePromptState({
      ordinal,
      commandId,
      resolve,
      reject,
    });
    state.phase = "prompting";
    _armPromptDeadline(state, ordinal);
    if (
      !writeJsonLineSafely({
        state,
        payload: { id: commandId, type: "prompt", message },
      })
    ) {
      failRpcChild({
        state,
        error: new Error("Failed to write prompt to planning RPC child stdin."),
        sendAbort: false,
      });
    }
  });
}

/** Closes the planning RPC conversation idempotently and rejects bad exits. */
function _closePlanningConversation(state: ConversationState): Promise<void> {
  if (state.closePromise !== undefined) {
    return state.closePromise;
  }
  state.closePromise = (async (): Promise<void> => {
    if (state.phase === "prompting") {
      failRpcChild({
        state,
        error: new Error("Planning conversation closed before prompt settled."),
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
    state.phase = "closed";
    const outcome = await teardownAndReap({ state, sendAbort: false });
    if (outcome.spawnError !== undefined) {
      throw new Error("Planning RPC child process errored during shutdown.", {
        cause: outcome.spawnError,
      });
    }
    if (
      state.escalatedToSignal ||
      outcome.signal !== undefined ||
      outcome.code !== 0
    ) {
      throw new Error(
        `Planning RPC child exited abnormally (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`,
      );
    }
  })();
  return state.closePromise;
}

/** Rejects whichever startup or prompt is pending once the child is gone. */
function _rejectPendingOperation(state: ConversationState, error: Error): void {
  const pendingOperation = state.startup ?? state.activePrompt;
  state.startup = undefined;
  state.activePrompt = undefined;
  pendingOperation?.reject(error);
}

/** Creates initial mutable `ConversationState` for a newly spawned child. */
function _createConversationState(
  options: Readonly<CreateConversationStateOptions>,
): ConversationState {
  const { openOptions } = options;
  const childState = createRpcChildState({
    hooks: {
      label: "planning",
      onEvent: (event) => {
        dispatchRpcEvent({ state, event });
      },
      onFailure: (error) => {
        _rejectPendingOperation(state, error);
      },
    },
    child: options.child,
    isDetached: options.isDetached,
    timeouts: options.timeouts,
    signal: openOptions.signal,
    killProcessGroup: openOptions.killProcessGroup,
  });
  const state: ConversationState = Object.assign(childState, {
    scope: openOptions.scope,
    runId: openOptions.runId,
    correlation: options.correlation,
    sawRuntimeStartupStatus: false,
    promptOrdinal: 0,
    startup: undefined,
    activePrompt: undefined,
    closePromise: undefined,
  });
  return state;
}

/** Arms the startup deadline and returns the readiness promise. */
function _awaitReadiness(state: ConversationState): Promise<void> {
  const { startupTimeoutMs } = state.timeouts;
  armRpcChildDeadline({
    state,
    timeoutMs: startupTimeoutMs,
    onExpired: () => {
      failStartupWithStderr({
        state,
        fallbackMessage: `Planning RPC child timed out waiting for readiness after ${startupTimeoutMs} ms.`,
        sendAbort: true,
      });
    },
  });
  return new Promise<void>((resolve, reject) => {
    state.startup = { resolve, reject };
  });
}

/**
 * Spawns one isolated Magpie planning RPC child with the fixed planning RPC
 * argv suffix, fresh correlation nonce, canonical cwd/home, private pipes,
 * and dedicated POSIX process group, waiting for authentic `magpie-plan`
 * readiness before returning a serial `Conversation` handle.
 */
export async function openConversation(
  options: Readonly<OpenConversationOptions>,
): Promise<Conversation> {
  _assertValidOpenInputs(options);
  const timeouts = createRpcChildTimeouts(options);
  const correlation =
    options.generateCorrelation?.() ?? randomBytes(16).toString("hex");
  if (!PLAN_CORRELATION_PATTERN.test(correlation)) {
    throw new Error("Generated planning correlation nonce is invalid.");
  }
  const isDetached = process.platform !== "win32";
  const child = spawnPlanningChildProcess({
    openOptions: options,
    correlation,
    isDetached,
  });
  const state = _createConversationState({
    openOptions: options,
    correlation,
    child,
    isDetached,
    timeouts,
  });
  const readyPromise = _awaitReadiness(state);
  attachRpcChildListeners(state);
  await readyPromise;
  return {
    prompt: (message: string) => {
      return _sendPlanningPrompt(state, message);
    },
    close: () => {
      return _closePlanningConversation(state);
    },
  };
}
