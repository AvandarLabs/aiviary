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
  awaitRpcReadiness,
  closeRpcConversation,
  findPromptProblem,
  sendRpcPrompt,
} from "../../rpcChild/rpcConversationHelpers.ts";
import { createVisibleReadTracker } from "../citations/citationsHelpers.ts";
import { PLAN_CORRELATION_PATTERN } from "../readPolicy/readPolicyArgvHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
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

/** Sends one serial planning prompt and awaits authenticated settlement. */
async function _sendPlanningPrompt(
  state: ConversationState,
  message: string,
): Promise<ConversationPromptResult> {
  const preError = findPromptProblem({ state, message });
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
    sendRpcPrompt({ state, ordinal, commandId, message });
  });
}

/** Rejects whichever startup or prompt is pending once the child is gone. */
function _rejectPendingOperation(
  options: Readonly<{ state: ConversationState; error: Error }>,
): void {
  const { state, error } = options;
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
        _rejectPendingOperation({ state, error });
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
  const readyPromise = awaitRpcReadiness(state);
  attachRpcChildListeners(state);
  await readyPromise;
  return {
    prompt: (message: string) => {
      return _sendPlanningPrompt(state, message);
    },
    close: () => {
      return closeRpcConversation(state);
    },
  };
}
