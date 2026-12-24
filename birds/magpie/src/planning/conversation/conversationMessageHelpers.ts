import { MAX_PLANNING_RESPONSE_BYTES } from "../records/recordsPathHelpers.ts";
import {
  isPlainRecord,
  isWellFormedUtf16,
} from "../sharedHelpers/jsonObjectHelpers.ts";
import type { ActivePromptState } from "./conversation.types.ts";

const _TURN_ACTIVITY_EVENTS = new Set([
  "turn_start",
  "turn_end",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
]);

/** Validates joined assistant text for nonblank well-formed 64 KiB bounds. */
function _validateJoinedAssistantText(textBlocks: readonly string[]): {
  text: string | undefined;
  error: string | undefined;
} {
  if (textBlocks.length === 0) {
    return {
      text: undefined,
      error: "Assistant finished without final text content.",
    };
  }
  const joined = textBlocks.join("");
  if (joined.trim().length === 0) {
    return {
      text: undefined,
      error: "Assistant finished with blank final text content.",
    };
  }
  if (!isWellFormedUtf16(joined)) {
    return {
      text: undefined,
      error: "Assistant response contained malformed Unicode.",
    };
  }
  if (Buffer.byteLength(joined, "utf8") > MAX_PLANNING_RESPONSE_BYTES) {
    return {
      text: undefined,
      error: "Assistant response exceeded 64 KiB planning limit.",
    };
  }
  return { text: joined, error: undefined };
}

/** Validates final assistant text blocks, ignoring reasoning blocks. */
function _collectStrictAssistantText(content: readonly unknown[]): {
  text: string | undefined;
  error: string | undefined;
} {
  if (
    content.some((block) => {
      return isPlainRecord(block) && block["type"] === "toolCall";
    })
  ) {
    return { text: undefined, error: undefined };
  }
  const textBlocks: string[] = [];
  const hasMalformedText = content.some((block) => {
    if (!isPlainRecord(block) || block["type"] !== "text") {
      return false;
    }
    if (typeof block["text"] !== "string") {
      return true;
    }
    textBlocks.push(block["text"]);
    return false;
  });
  if (hasMalformedText) {
    return {
      text: undefined,
      error: "Assistant message_end contained malformed text block.",
    };
  }
  return _validateJoinedAssistantText(textBlocks);
}

/** Extracts final assistant text from a `message_end` event with `stop`. */
function _extractFinalAssistantCandidate(
  message: Readonly<Record<string, unknown>>,
): { text: string | undefined; error: string | undefined } {
  if (
    message["stopReason"] !== "stop" ||
    message["errorMessage"] !== undefined
  ) {
    return { text: undefined, error: undefined };
  }
  const content = message["content"];
  if (!Array.isArray(content)) {
    return {
      text: undefined,
      error: "Assistant message_end had malformed content.",
    };
  }
  return _collectStrictAssistantText(content);
}

/** Invalidates a premature `settled` status if more turn work arrives. */
function _invalidatePrematureSettledStatus(
  activePrompt: ActivePromptState,
): void {
  if (activePrompt.settledStatusVerified) {
    activePrompt.settledStatusInvalid = true;
    activePrompt.settledStatusVerified = false;
  }
}

/** Resets candidate text if a `turn_end` bore tools or non-stop assistant. */
function _onPromptTurnEnd(
  activePrompt: ActivePromptState,
  event: Readonly<Record<string, unknown>>,
): void {
  const toolResults = event["toolResults"];
  const message = event["message"];
  const hasToolResults = Array.isArray(toolResults) && toolResults.length > 0;
  const isNonStopAssistant =
    isPlainRecord(message) &&
    message["role"] === "assistant" &&
    message["stopReason"] !== "stop";
  if (hasToolResults || isNonStopAssistant) {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
  }
}

/** Processes assistant `message_end` and resets candidates on turns/tools. */
export function onPromptTurnOrMessageEvent(
  options: Readonly<{
    activePrompt: ActivePromptState;
    event: Readonly<Record<string, unknown>>;
  }>,
): void {
  const { activePrompt, event } = options;
  const eventType = event["type"];
  if (typeof eventType !== "string" || !_TURN_ACTIVITY_EVENTS.has(eventType)) {
    return;
  }
  _invalidatePrematureSettledStatus(activePrompt);
  if (eventType === "turn_start") {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
    return;
  }
  if (eventType === "turn_end") {
    _onPromptTurnEnd(activePrompt, event);
    return;
  }
  if (eventType === "message_end") {
    const message = event["message"];
    if (!isPlainRecord(message) || message["role"] !== "assistant") {
      return;
    }
    const extracted = _extractFinalAssistantCandidate(message);
    activePrompt.candidateText = extracted.text;
    activePrompt.candidateError = extracted.error;
    return;
  }
  if (eventType === "tool_execution_start") {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
    activePrompt.readTracker.recordToolExecutionStart(event);
    return;
  }
  activePrompt.readTracker.recordToolExecutionEnd(event);
}

/** Finds the first settlement precondition violation or returns undefined. */
export function findSettlementFailureReason(
  options: Readonly<{
    activePrompt: Readonly<ActivePromptState>;
    event: Readonly<Record<string, unknown>>;
  }>,
): string | undefined {
  const { activePrompt, event } = options;
  if (!activePrompt.started) {
    return "Prompt settled before receiving started disposition.";
  }
  if (event["aborted"] !== false) {
    return "Planning prompt settlement was aborted.";
  }
  if (
    !activePrompt.settledStatusVerified ||
    activePrompt.settledStatusInvalid ||
    activePrompt.settledStatusCount !== 1
  ) {
    return `Planning prompt ${activePrompt.ordinal} settled without matching clean magpie-plan status.`;
  }
  if (
    activePrompt.candidateError !== undefined ||
    activePrompt.candidateText === undefined
  ) {
    return (
      activePrompt.candidateError ??
      "Planning prompt settled without a final stop assistant text response."
    );
  }
  return undefined;
}
