import {
  clearRpcChildDeadline,
  failRpcChild,
  writeJsonLineSafely,
} from "../../rpcChild/rpcProcessHelpers.ts";
import {
  checkPromptResponse,
  completeRpcStartup,
  onRpcRuntimeStatus,
} from "../../rpcChild/rpcConversationHelpers.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../runtime/session/buildStatus.ts";
import {
  MAGPIE_BUILD_STATUS_KEY,
  parseBuildStatusText,
} from "../buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import type { BuildStatus } from "../buildChild/buildChild.types.ts";
import type { StepOutcome } from "../records/delivery.types.ts";
import type {
  ActiveStep,
  BuildConversationState,
  SettledBuildStatus,
} from "./buildConversation.types.ts";
import { createProgressFromEvent } from "./buildProgressHelpers.ts";
import { getConsentAnswer } from "./consentHelpers.ts";

type RpcEvent = Record<string, unknown>;

const _UNSUPPORTED_DIALOG_METHODS = new Set(["select", "input", "editor"]);

/** Events that show new model work. None may follow a settled status. */
const _WORK_EVENTS = new Set([
  "agent_start",
  "turn_start",
  "tool_execution_start",
  "compaction_start",
]);

/** Outcomes that a run may have after a stop or its own gate aborted it. */
const _ABORTED_OUTCOMES: ReadonlySet<StepOutcome> = new Set([
  "stopped",
  "not-reproduced",
  "unverified",
]);

/** Fails the running step, or the idle child, and closes it. */
function _fail(
  options: Readonly<{ state: BuildConversationState; reason: string }>,
): void {
  const { state, reason } = options;
  failRpcChild({ state, error: new Error(reason) });
}

/** Hands the status of a finished step to the caller. */
function _completeStep(
  options: Readonly<{
    state: BuildConversationState;
    step: ActiveStep;
    status: SettledBuildStatus;
  }>,
): void {
  const { state, step, status } = options;
  clearRpcChildDeadline(state);
  state.activeStep = undefined;
  state.phase = "idle";
  step.endController.abort();
  step.resolve(status);
}

/**
 * Accepts the snapshot of the active step and then its settled status.
 *
 * A step has one run, so both must name the same one.
 */
function _onStepStatus(
  options: Readonly<{
    state: BuildConversationState;
    status: Exclude<BuildStatus, { phase: "ready" }>;
  }>,
): void {
  const { state, status } = options;
  const { activeStep } = state;
  if (activeStep === undefined || activeStep.settledStatus !== undefined) {
    _fail({
      state,
      reason: "The build child sent a status that no step expects.",
    });
    return;
  }
  if (status.stepNumber !== activeStep.stepNumber) {
    _fail({
      state,
      reason: `The build child sent the status of step ${status.stepNumber} during step ${activeStep.stepNumber}.`,
    });
    return;
  }
  const { snapshotRunId } = activeStep;
  if (status.phase === "snapshot") {
    if (snapshotRunId !== undefined) {
      _fail({
        state,
        reason: "The build child sent a second snapshot of one step.",
      });
      return;
    }
    activeStep.snapshotRunId = status.guardRunId;
    activeStep.onSnapshot?.(status.guardRunId);
    return;
  }
  if (snapshotRunId !== undefined && status.guardRunId !== snapshotRunId) {
    _fail({ state, reason: "The build child sent the status of another run." });
    return;
  }
  activeStep.settledStatus = status;
}

/** Accepts this launch's ready status and those of the active step. */
function _onBuildStatus(
  options: Readonly<{ state: BuildConversationState; statusText: unknown }>,
): void {
  const { state, statusText } = options;
  const status = parseBuildStatusText(statusText);
  const isOfThisChild =
    status !== undefined &&
    status.buildId === state.buildId &&
    status.nonce === state.nonce &&
    status.cwd === state.scope.cwd;
  if (!isOfThisChild) {
    _fail({
      state,
      reason: "The build child sent a status that is not its own.",
    });
    return;
  }
  if (status.phase === "ready") {
    if (state.phase === "starting") {
      completeRpcStartup(state);
      return;
    }
    _fail({ state, reason: "The build child sent a second ready status." });
    return;
  }
  _onStepStatus({ state, status });
}

/** Shows a consent question of the running step and sends the answer back. */
function _onConfirmRequest(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { activeStep } = state;
  const { id, title, message } = event;
  if (
    activeStep === undefined ||
    activeStep.settledStatus !== undefined ||
    typeof id !== "string" ||
    activeStep.consentIds.has(id) ||
    typeof title !== "string" ||
    typeof message !== "string"
  ) {
    _fail({
      state,
      reason: "The build child sent an unexpected confirm request.",
    });
    return;
  }
  activeStep.consentIds.add(id);
  void getConsentAnswer({
    askConsent: state.askConsent,
    title,
    message,
    signal: activeStep.endController.signal,
  }).then((confirmed) => {
    // A child that has gone since no longer needs an answer.
    writeJsonLineSafely({
      state,
      payload: { type: "extension_ui_response", id, confirmed },
    });
  });
}

/** Handles one `extension_ui_request` event from the RPC stream. */
function _onUiRequest(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { method, statusKey, statusText } = event;
  if (method === "confirm") {
    _onConfirmRequest({ state, event });
    return;
  }
  if (typeof method === "string" && _UNSUPPORTED_DIALOG_METHODS.has(method)) {
    _fail({
      state,
      reason: `The build child sent an unexpected ${method} request.`,
    });
    return;
  }
  if (method !== "setStatus") {
    return;
  }
  if (statusKey === MAGPIE_RUNTIME_STATUS_KEY) {
    onRpcRuntimeStatus({ state, statusText });
    return;
  }
  if (statusKey === MAGPIE_BUILD_STATUS_KEY) {
    _onBuildStatus({ state, statusText });
  }
}

/** Accepts one response. It also ends a measurement, which has no agent run. */
function _onResponse(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { activeStep } = state;
  const result = checkPromptResponse({
    state,
    event,
    activePrompt: activeStep,
    expectedDisposition: activeStep?.isMeasurement ? "handled" : "started",
  });
  if (result.kind === "failed") {
    _fail({ state, reason: result.reason });
    return;
  }
  if (result.kind === "ignored" || activeStep === undefined) {
    return;
  }
  activeStep.responseReceived = true;
  if (!activeStep.isMeasurement) {
    return;
  }
  const { settledStatus } = activeStep;
  if (settledStatus === undefined) {
    _fail({
      state,
      reason: `Step ${activeStep.stepNumber} ended without a status.`,
    });
    return;
  }
  _completeStep({ state, step: activeStep, status: settledStatus });
}

/** Ends a model step whose status has arrived and fits how its run ended. */
function _onAgentSettled(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { activeStep } = state;
  if (activeStep === undefined || activeStep.isMeasurement) {
    _fail({
      state,
      reason: "The build child settled a model run that nobody started.",
    });
    return;
  }
  const { stepNumber, settledStatus, responseReceived } = activeStep;
  if (!responseReceived || settledStatus === undefined) {
    _fail({ state, reason: `Step ${stepNumber} ended without a status.` });
    return;
  }
  const { outcome } = settledStatus;
  if (event["aborted"] !== false && !_ABORTED_OUTCOMES.has(outcome)) {
    _fail({
      state,
      reason: `Step ${stepNumber} was aborted but claims to be ${outcome}.`,
    });
    return;
  }
  _completeStep({ state, step: activeStep, status: settledStatus });
}

/** Reports what the model does and refuses work after a settled status. */
function _onWorkEvent(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { activeStep } = state;
  if (activeStep?.settledStatus !== undefined) {
    _fail({
      state,
      reason: `Step ${activeStep.stepNumber} went on after its status.`,
    });
    return;
  }
  const progress = createProgressFromEvent(event);
  if (activeStep !== undefined && progress !== undefined) {
    state.onProgress(progress);
  }
}

/**
 * Handles one event of a build child.
 *
 * Called for every line the child prints. Streamed text is never read, so a
 * model that claims success cannot finish a step.
 */
export function dispatchBuildEvent(
  options: Readonly<{
    state: BuildConversationState;
    event: Readonly<RpcEvent>;
  }>,
): void {
  const { state, event } = options;
  const { type, error } = event;
  if (state.phase === "closed" || typeof type !== "string") {
    return;
  }
  if (type === "extension_error") {
    const message = typeof error === "string" ? error : "Unknown error.";
    _fail({ state, reason: `The build child reported an error: ${message}` });
    return;
  }
  if (type === "extension_ui_request") {
    _onUiRequest({ state, event });
    return;
  }
  if (type === "response") {
    _onResponse({ state, event });
    return;
  }
  if (type === "agent_settled") {
    _onAgentSettled({ state, event });
    return;
  }
  if (_WORK_EVENTS.has(type)) {
    _onWorkEvent({ state, event });
  }
}
