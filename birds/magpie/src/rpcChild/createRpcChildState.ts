import type {
  ConversationChildProcess,
  ConversationTimeouts,
  ProcessExitOutcome,
  RpcChildHooks,
  RpcChildState,
} from "./rpcChild.types.ts";
import {
  RPC_KILL_GRACE_MS,
  RPC_PROMPT_TIMEOUT_MS,
  RPC_SHUTDOWN_GRACE_MS,
  RPC_STARTUP_TIMEOUT_MS,
} from "./rpcChild.constants.ts";
import { defaultKillProcessGroup } from "./rpcProcessHelpers.ts";
import { createInitialStartupStderrState } from "./rpcStderrHelpers.ts";

type CreateRpcChildStateOptions = {
  hooks: RpcChildHooks;
  child: ConversationChildProcess;
  isDetached: boolean;
  timeouts: ConversationTimeouts;
  signal?: AbortSignal;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
};

/** Validates a positive safe millisecond timeout parameter. */
function _assertPositiveTimeout(
  options: Readonly<{ value: number; label: string }>,
): number {
  const { value, label } = options;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

/** Validates timeout overrides and fills the rest with the shared limits. */
export function createRpcChildTimeouts(
  overrides: Readonly<Partial<ConversationTimeouts>> = {},
): ConversationTimeouts {
  return {
    startupTimeoutMs: _assertPositiveTimeout({
      value: overrides.startupTimeoutMs ?? RPC_STARTUP_TIMEOUT_MS,
      label: "startupTimeoutMs",
    }),
    promptTimeoutMs: _assertPositiveTimeout({
      value: overrides.promptTimeoutMs ?? RPC_PROMPT_TIMEOUT_MS,
      label: "promptTimeoutMs",
    }),
    shutdownGraceMs: _assertPositiveTimeout({
      value: overrides.shutdownGraceMs ?? RPC_SHUTDOWN_GRACE_MS,
      label: "shutdownGraceMs",
    }),
    killGraceMs: _assertPositiveTimeout({
      value: overrides.killGraceMs ?? RPC_KILL_GRACE_MS,
      label: "killGraceMs",
    }),
  };
}

/** Creates the process state of a newly spawned child in phase `starting`. */
export function createRpcChildState(
  options: Readonly<CreateRpcChildStateOptions>,
): RpcChildState {
  let resolveExit!: (outcome: ProcessExitOutcome) => void;
  const exitPromise = new Promise<ProcessExitOutcome>((resolve) => {
    resolveExit = resolve;
  });
  return {
    hooks: options.hooks,
    child: options.child,
    isDetached: options.isDetached,
    timeouts: options.timeouts,
    signal: options.signal,
    killProcessGroup: options.killProcessGroup ?? defaultKillProcessGroup,
    abortCommandIds: new Set(),
    frameBuffer: { chunks: [], pendingBytes: 0 },
    startupStderr: createInitialStartupStderrState(),
    exitPromise,
    resolveExit,
    phase: "starting",
    abortCounter: 0,
    deadlineTimer: undefined,
    exitOutcome: undefined,
    teardownPromise: undefined,
    closingInitiated: false,
    escalatedToSignal: false,
    failedByOperation: false,
    idleFailure: undefined,
    onAbortSignal: undefined,
  };
}
