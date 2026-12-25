import {
  checkPromptResponse,
  completeRpcStartup,
  onRpcRuntimeStatus,
} from "../../rpcChild/rpcConversationHelpers.ts";
import {
  clearRpcChildDeadline,
  failRpcChild,
} from "../../rpcChild/rpcProcessHelpers.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../runtime/session/buildStatus.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
} from "../readPolicy/readPolicyStatusHelpers.ts";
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
    if (
      matchesMeta &&
      payload.phase === "ready" &&
      payload.promptOrdinal === 0
    ) {
      completeRpcStartup(state);
    }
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
    onRpcRuntimeStatus({ state, statusText: event["statusText"] });
    return;
  }
  if (event["statusKey"] === MAGPIE_PLAN_STATUS_KEY) {
    _onPlanningStatusUpdate(state, event["statusText"]);
  }
}

/** Validates an incoming RPC `response` line against the active prompt. */
function _onRpcResponse(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  const { activePrompt } = state;
  const result = checkPromptResponse({
    state,
    event,
    activePrompt,
    expectedDisposition: "started",
  });
  if (result.kind === "failed") {
    failRpcChild({ state, error: new Error(result.reason) });
    return;
  }
  if (result.kind === "accepted" && activePrompt !== undefined) {
    activePrompt.responseReceived = true;
    activePrompt.started = true;
  }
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
