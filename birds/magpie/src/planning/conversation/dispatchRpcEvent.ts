import {
  clearRpcChildDeadline,
  failRpcChild,
  failStartupWithStderr,
} from "../../rpcChild/rpcProcessHelpers.ts";
import { clearStartupStderr } from "../../rpcChild/rpcStderrHelpers.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../runtime/session/buildStatus.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
} from "../readPolicy/readPolicyStatusHelpers.ts";
import { isPlainRecord } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  ActivePromptState,
  ConversationState,
} from "./conversation.types.ts";
import {
  findSettlementFailureReason,
  onPromptTurnOrMessageEvent,
} from "./conversationMessageHelpers.ts";

const _FORBIDDEN_DIALOG_METHODS = new Set([
  "confirm",
  "select",
  "input",
  "editor",
]);

/** Completes startup once authentic `magpie-plan` ready (ordinal 0) arrives. */
function _completeStartupIfReady(
  state: ConversationState,
  matchesReady: boolean,
): void {
  if (!matchesReady || state.startup === undefined) {
    return;
  }
  const startup = state.startup;
  clearRpcChildDeadline(state);
  state.startup = undefined;
  state.phase = "idle";
  clearStartupStderr(state);
  startup.resolve();
}

/** Records one authenticated `settled` planning status on `activePrompt`. */
function _recordSettledPlanningStatus(
  activePrompt: ActivePromptState,
  promptOrdinal: number,
): void {
  if (
    activePrompt.started &&
    promptOrdinal === activePrompt.ordinal &&
    !activePrompt.settledStatusVerified &&
    activePrompt.settledStatusCount === 0
  ) {
    activePrompt.settledStatusVerified = true;
    activePrompt.settledStatusCount += 1;
    return;
  }
  activePrompt.settledStatusInvalid = true;
  activePrompt.settledStatusVerified = false;
}

/** Evaluates an authenticated `magpie-plan` `setStatus` UI request. */
function _onPlanningStatusUpdate(
  state: ConversationState,
  statusText: unknown,
): void {
  const payload = parsePlanningStatusText(statusText);
  const matchesMeta =
    payload !== undefined &&
    payload.runId === state.runId &&
    payload.correlation === state.correlation &&
    payload.cwd === state.scope.cwd;
  if (state.phase === "starting") {
    _completeStartupIfReady(
      state,
      matchesMeta && payload.phase === "ready" && payload.promptOrdinal === 0,
    );
    return;
  }
  if (payload?.phase === "ready") {
    failRpcChild({
      state,
      error: new Error("Unexpected duplicate planning readiness status."),
    });
    return;
  }
  if (
    state.phase === "prompting" &&
    state.activePrompt !== undefined &&
    matchesMeta &&
    payload.phase === "settled"
  ) {
    _recordSettledPlanningStatus(state.activePrompt, payload.promptOrdinal);
  }
}

/** Tracks `magpie-runtime` progression and fails on latched blocks. */
function _onRuntimeStatusUpdate(
  state: ConversationState,
  statusText: unknown,
): void {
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
  const fallbackMessage = `Magpie planning runtime preflight or session blocked: ${statusText}`;
  if (state.phase === "starting") {
    failStartupWithStderr({ state, fallbackMessage, sendAbort: true });
    return;
  }
  failRpcChild({ state, error: new Error(fallbackMessage) });
}

/** Handles one `extension_ui_request` event from the RPC stream. */
function _onExtensionUiRequest(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  const method = event["method"];
  if (typeof method === "string" && _FORBIDDEN_DIALOG_METHODS.has(method)) {
    failRpcChild({
      state,
      error: new Error(
        `Unexpected interactive RPC UI request (${method}) in planning mode.`,
      ),
    });
    return;
  }
  if (method !== "setStatus") {
    return;
  }
  if (event["statusKey"] === MAGPIE_RUNTIME_STATUS_KEY) {
    _onRuntimeStatusUpdate(state, event["statusText"]);
    return;
  }
  if (event["statusKey"] === MAGPIE_PLAN_STATUS_KEY) {
    _onPlanningStatusUpdate(state, event["statusText"]);
  }
}

/** Validates a correlated `prompt` RPC response for `activePrompt`. */
function _acceptPromptResponse(
  state: ConversationState,
  activePrompt: ActivePromptState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (activePrompt.responseReceived) {
    failRpcChild({
      state,
      error: new Error(
        "Received duplicate RPC response for active planning prompt.",
      ),
    });
    return;
  }
  activePrompt.responseReceived = true;
  if (event["success"] !== true) {
    const errorMessage =
      typeof event["error"] === "string"
        ? event["error"]
        : "Prompt preflight failed.";
    failRpcChild({
      state,
      error: new Error(`Planning prompt rejected: ${errorMessage}`),
    });
    return;
  }
  const data = event["data"];
  const disposition = isPlainRecord(data) ? data["disposition"] : undefined;
  if (disposition !== "started") {
    failRpcChild({
      state,
      error: new Error(
        `Planning prompt was not started (disposition=${String(disposition)}).`,
      ),
    });
    return;
  }
  activePrompt.started = true;
}

/** Validates an incoming RPC `response` line against the active prompt. */
function _onRpcResponse(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  const id = event["id"];
  if (
    event["command"] === "abort" &&
    typeof id === "string" &&
    state.abortCommandIds.has(id)
  ) {
    return;
  }
  if (event["command"] === "parse" && event["success"] === false) {
    failRpcChild({
      state,
      error: new Error("Planning RPC child reported a protocol parse fault."),
    });
    return;
  }
  if (state.phase !== "prompting" || state.activePrompt === undefined) {
    failRpcChild({
      state,
      error: new Error(
        "Received unexpected RPC response while no prompt was active.",
      ),
    });
    return;
  }
  if (id !== state.activePrompt.commandId || event["command"] !== "prompt") {
    failRpcChild({
      state,
      error: new Error(
        "Received mismatched RPC command response during prompt.",
      ),
    });
    return;
  }
  _acceptPromptResponse(state, state.activePrompt, event);
}

/** Validates complete authenticated settlement on `agent_settled`. */
function _onAgentSettled(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (state.phase !== "prompting" || state.activePrompt === undefined) {
    failRpcChild({
      state,
      error: new Error(
        "Received unexpected agent_settled without an active prompt.",
      ),
    });
    return;
  }
  const activePrompt = state.activePrompt;
  const failureReason = findSettlementFailureReason({ activePrompt, event });
  if (failureReason !== undefined || activePrompt.candidateText === undefined) {
    failRpcChild({
      state,
      error: new Error(
        failureReason ?? "Incomplete planning prompt settlement.",
      ),
    });
    return;
  }
  clearRpcChildDeadline(state);
  const finalText = activePrompt.candidateText;
  const finalReads = activePrompt.readTracker.getReads();
  state.activePrompt = undefined;
  state.phase = "idle";
  activePrompt.resolve({ text: finalText, reads: finalReads });
}

/** Dispatches one parsed RPC JSON object to the state machine. */
export function dispatchRpcEvent(
  options: Readonly<{
    state: ConversationState;
    event: Readonly<Record<string, unknown>>;
  }>,
): void {
  const { state, event } = options;
  if (state.phase === "closed") {
    return;
  }
  const eventType = event["type"];
  if (eventType === "extension_error") {
    const message =
      typeof event["error"] === "string"
        ? event["error"]
        : "Extension failed inside planning child.";
    failRpcChild({
      state,
      error: new Error(`Planning extension error: ${message}`),
    });
    return;
  }
  if (eventType === "extension_ui_request") {
    _onExtensionUiRequest(state, event);
    return;
  }
  if (eventType === "response") {
    _onRpcResponse(state, event);
    return;
  }
  if (eventType === "agent_settled") {
    _onAgentSettled(state, event);
    return;
  }
  if (
    state.phase === "prompting" &&
    state.activePrompt !== undefined &&
    state.activePrompt.started
  ) {
    onPromptTurnOrMessageEvent({ activePrompt: state.activePrompt, event });
  }
}
