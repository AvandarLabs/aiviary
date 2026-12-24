import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { createVisibleReadTracker } from "../citations/citationsHelpers.ts";
import { PLAN_CORRELATION_PATTERN } from "../readPolicy/readPolicyArgvHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  ActivePromptState,
  Conversation,
  ConversationChildProcess,
  ConversationPromptResult,
  ConversationState,
  ConversationTimeouts,
  OpenConversationOptions,
  ProcessExitOutcome,
} from "./conversation.types.ts";
import {
  PLANNING_KILL_GRACE_MS,
  PLANNING_PROMPT_TIMEOUT_MS,
  PLANNING_SHUTDOWN_GRACE_MS,
  PLANNING_STARTUP_TIMEOUT_MS,
} from "./conversation.constants.ts";
import {
  consumeStdoutChunk,
  onStdoutEnd,
} from "./conversationFramingHelpers.ts";
import {
  attachProcessListeners,
  defaultKillProcessGroup,
  failConversation,
  failStartupWithStderr,
  teardownAndReap,
  writeJsonLineSafely,
} from "./conversationProcessHelpers.ts";
import { spawnPlanningChildProcess } from "./spawnPlanningChildProcess.ts";
import { createInitialStartupStderrState } from "./conversationStderrHelpers.ts";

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
  state: ConversationState;
  ordinal: number;
  commandId: string;
  resolve: (result: ConversationPromptResult) => void;
  reject: (error: Error) => void;
};

/** Validates a positive safe millisecond timeout parameter. */
function _assertPositiveTimeout(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

/** Validates and defaults all timeout options for `openConversation`. */
function _buildConversationTimeouts(
  options: Readonly<OpenConversationOptions>,
): ConversationTimeouts {
  return {
    startupTimeoutMs: _assertPositiveTimeout(
      options.startupTimeoutMs ?? PLANNING_STARTUP_TIMEOUT_MS,
      "startupTimeoutMs",
    ),
    promptTimeoutMs: _assertPositiveTimeout(
      options.promptTimeoutMs ?? PLANNING_PROMPT_TIMEOUT_MS,
      "promptTimeoutMs",
    ),
    shutdownGraceMs: _assertPositiveTimeout(
      options.shutdownGraceMs ?? PLANNING_SHUTDOWN_GRACE_MS,
      "shutdownGraceMs",
    ),
    killGraceMs: _assertPositiveTimeout(
      options.killGraceMs ?? PLANNING_KILL_GRACE_MS,
      "killGraceMs",
    ),
  };
}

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
    failConversation({ state, error: cancelError });
    return cancelError;
  }
  return undefined;
}

/** Creates fresh per-prompt mutable tracking state with armed timeout. */
function _createActivePromptState(
  options: Readonly<CreateActivePromptStateOptions>,
): ActivePromptState {
  const timer = setTimeout(() => {
    failConversation({
      state: options.state,
      error: new Error(
        `Planning prompt ${options.ordinal} timed out after ${options.state.timeouts.promptTimeoutMs} ms.`,
      ),
    });
  }, options.state.timeouts.promptTimeoutMs);
  timer.unref?.();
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
    timer,
    resolve: options.resolve,
    reject: options.reject,
  };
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
      state,
      ordinal,
      commandId,
      resolve,
      reject,
    });
    state.phase = "prompting";
    if (
      !writeJsonLineSafely({
        state,
        payload: { id: commandId, type: "prompt", message },
      })
    ) {
      failConversation({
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
    if (state.phase === "prompting" && state.activePrompt !== undefined) {
      const activePrompt = state.activePrompt;
      state.activePrompt = undefined;
      state.phase = "closed";
      state.failedByOperation = true;
      await teardownAndReap({ state, sendAbort: true });
      activePrompt.reject(
        new Error("Planning conversation closed before prompt settled."),
      );
      return;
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

/** Creates initial mutable `ConversationState` for a newly spawned child. */
function _createConversationState(
  options: Readonly<CreateConversationStateOptions>,
): {
  state: ConversationState;
  resolveExit: (outcome: ProcessExitOutcome) => void;
} {
  let resolveExit!: (outcome: ProcessExitOutcome) => void;
  const exitPromise = new Promise<ProcessExitOutcome>((resolve) => {
    resolveExit = resolve;
  });
  const state: ConversationState = {
    scope: options.openOptions.scope,
    runId: options.openOptions.runId,
    correlation: options.correlation,
    child: options.child,
    isDetached: options.isDetached,
    timeouts: options.timeouts,
    signal: options.openOptions.signal,
    killProcessGroup:
      options.openOptions.killProcessGroup ?? defaultKillProcessGroup,
    abortCommandIds: new Set(),
    frameBuffer: { chunks: [], pendingBytes: 0 },
    startupStderr: createInitialStartupStderrState(),
    exitPromise,
    phase: "starting",
    sawRuntimeStartupStatus: false,
    promptOrdinal: 0,
    abortCounter: 0,
    startup: undefined,
    activePrompt: undefined,
    exitOutcome: undefined,
    teardownPromise: undefined,
    closePromise: undefined,
    closingInitiated: false,
    escalatedToSignal: false,
    failedByOperation: false,
    idleFailure: undefined,
    onAbortSignal: undefined,
  };
  return { state, resolveExit };
}

/** Arms startup timeout and abort listener, returning the readiness promise. */
function _armStartupAndSignal(
  state: ConversationState,
  startupTimeoutMs: number,
): Promise<void> {
  const readyPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      failStartupWithStderr({
        state,
        fallbackMessage: `Planning RPC child timed out waiting for readiness after ${startupTimeoutMs} ms.`,
        sendAbort: true,
      });
    }, startupTimeoutMs);
    timer.unref?.();
    state.startup = { timer, resolve, reject };
  });
  if (state.signal !== undefined) {
    const onAbort = (): void => {
      failConversation({
        state,
        error: new Error("Planning conversation was cancelled."),
      });
    };
    state.onAbortSignal = onAbort;
    state.signal.addEventListener("abort", onAbort, { once: true });
  }
  return readyPromise;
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
  const timeouts = _buildConversationTimeouts(options);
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
  const { state, resolveExit } = _createConversationState({
    openOptions: options,
    correlation,
    child,
    isDetached,
    timeouts,
  });
  const readyPromise = _armStartupAndSignal(state, timeouts.startupTimeoutMs);
  attachProcessListeners({
    state,
    resolveExit,
    onStdoutChunk: consumeStdoutChunk,
    onStdoutEnd,
  });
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
