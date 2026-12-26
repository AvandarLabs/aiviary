import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { WALL_BUDGET_MS } from "../../guards/bindGuards/bindGuards.types.ts";
import {
  createRpcChildState,
  createRpcChildTimeouts,
} from "../../rpcChild/createRpcChildState.ts";
import type { ConversationChildProcess } from "../../rpcChild/rpcChild.types.ts";
import { attachRpcChildListeners } from "../../rpcChild/rpcListenerHelpers.ts";
import {
  awaitRpcReadiness,
  closeRpcConversation,
  findPromptProblem,
  sendRpcPrompt,
} from "../../rpcChild/rpcConversationHelpers.ts";
import { spawnMagpieRpcChild } from "../../rpcChild/spawnMagpieRpcChild/spawnMagpieRpcChild.ts";
import { buildBuildChildArgvSuffix } from "../buildChild/buildChildArgvHelpers/buildChildArgvHelpers.ts";
import { MAGPIE_BUILD_MEASURE_COMMAND } from "../buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import type {
  BuildConversation,
  BuildConversationState,
  BuildStepRequest,
  OpenBuildConversationOptions,
  SettledBuildStatus,
} from "./buildConversation.types.ts";
import { dispatchBuildEvent } from "./dispatchBuildEvent.ts";

/**
 * Time for one step. The child stops itself after 60 minutes, and the extra
 * five let it report that stop.
 */
const _STEP_TIMEOUT_MS = WALL_BUDGET_MS + 5 * 60_000;

/** Launches Magpie itself as the build child of one build. */
function _spawnBuildChild(
  options: Readonly<{
    openOptions: Readonly<OpenBuildConversationOptions>;
    nonce: string;
    isDetached: boolean;
  }>,
): ConversationChildProcess {
  const { openOptions, nonce, isDetached } = options;
  const { entry, scope, buildId, env = {}, spawnProcess } = openOptions;
  return spawnMagpieRpcChild({
    entry,
    cwd: scope.cwd,
    birdHome: scope.birdHome,
    argvSuffix: buildBuildChildArgvSuffix({ buildId, nonce }),
    env,
    isDetached,
    spawnProcess,
  });
}

/** Rejects the startup or step that a lost child leaves behind. */
function _rejectPending(
  options: Readonly<{ state: BuildConversationState; error: Error }>,
): void {
  const { state, error } = options;
  const { startup, activeStep } = state;
  state.startup = undefined;
  state.activeStep = undefined;
  activeStep?.endController.abort();
  (startup ?? activeStep)?.reject(error);
}

/** Creates the state of a build child that was just spawned. */
function _createState(
  options: Readonly<{
    openOptions: Readonly<OpenBuildConversationOptions>;
    nonce: string;
    isDetached: boolean;
    child: ConversationChildProcess;
  }>,
): BuildConversationState {
  const { openOptions, nonce, isDetached, child } = options;
  const { scope, buildId, askConsent, onProgress, signal, timeouts } =
    openOptions;
  const childState = createRpcChildState({
    hooks: {
      label: "build",
      onEvent: (event) => {
        dispatchBuildEvent({ state, event });
      },
      onFailure: (error) => {
        _rejectPending({ state, error });
      },
    },
    child,
    isDetached,
    timeouts: createRpcChildTimeouts({
      promptTimeoutMs: _STEP_TIMEOUT_MS,
      ...timeouts,
    }),
    signal,
    killProcessGroup: openOptions.killProcessGroup,
  });
  const state: BuildConversationState = Object.assign(childState, {
    scope,
    buildId,
    nonce,
    askConsent,
    onProgress,
    sawRuntimeStartupStatus: false,
    startup: undefined,
    activeStep: undefined,
    closePromise: undefined,
  });
  return state;
}

/** Sends one step and waits until its status and its run have both ended. */
async function _sendStep(
  options: Readonly<BuildStepRequest & { state: BuildConversationState }>,
): Promise<SettledBuildStatus> {
  const { state, stepNumber } = options;
  const isMeasurement = options.message === undefined;
  const message = options.message ?? `/${MAGPIE_BUILD_MEASURE_COMMAND}`;
  const problem = findPromptProblem({ state, message });
  if (problem !== undefined) {
    await state.teardownPromise;
    throw problem;
  }
  const commandId = `build-step-${stepNumber}`;
  return new Promise<SettledBuildStatus>((resolve, reject) => {
    state.activeStep = {
      stepNumber,
      commandId,
      isMeasurement,
      consentIds: new Set(),
      endController: new AbortController(),
      onSnapshot: options.onSnapshot,
      resolve,
      reject,
      responseReceived: false,
      snapshotRunId: undefined,
      settledStatus: undefined,
    };
    sendRpcPrompt({ state, ordinal: stepNumber, commandId, message });
  });
}

/**
 * Starts one guarded build child and waits until it is ready.
 *
 * The child runs the steps of one build, one after another. Anything it sends
 * that does not fit the running step fails that step and closes the child.
 */
export async function openBuildConversation(
  options: Readonly<OpenBuildConversationOptions>,
): Promise<BuildConversation> {
  const {
    generateNonce = () => {
      return randomBytes(16).toString("hex");
    },
  } = options;
  if (options.signal?.aborted) {
    throw new Error("Build conversation was cancelled before launch.");
  }
  if (!isAbsolute(options.entry)) {
    throw new Error("A build child needs the absolute path of Magpie's entry.");
  }
  const nonce = generateNonce();
  const isDetached = process.platform !== "win32";
  const child = _spawnBuildChild({ openOptions: options, nonce, isDetached });
  const state = _createState({
    openOptions: options,
    nonce,
    isDetached,
    child,
  });
  const readiness = awaitRpcReadiness(state);
  attachRpcChildListeners(state);
  await readiness;
  return {
    nonce,
    sendStep: (step) => {
      return _sendStep({ ...step, state });
    },
    close: () => {
      return closeRpcConversation(state);
    },
  };
}
