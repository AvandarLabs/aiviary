import type {
  ExtensionContext,
  MessageEndEvent,
  MessageEndEventResult,
  MessageStartEvent,
  MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";

/** Checks whether an arbitrary extension event message has `role === "assistant"`. */
function _isAssistantEventMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "role" in message &&
    message.role === "assistant"
  );
}

/** Builds an empty same-role aborted replacement before tools run. */
function _buildAbortedAssistantReplacement(
  message: Readonly<Extract<MessageEndEvent["message"], { role: "assistant" }>>,
): MessageEndEventResult {
  return {
    message: {
      ...message,
      role: "assistant",
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    },
  };
}

/**
 * Resets assistant stream cursor at the start of an assistant reply.
 *
 * Called by `bindGuards` on `message_start`.
 */
export function onMessageStartHook(
  options: Readonly<{
    controller: GuardController;
    event: MessageStartEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { controller, event, ctx } = options;
  const run = controller.activeRun;
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  if (!_isAssistantEventMessage(event.message)) {
    return;
  }
  run.setContext(ctx);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
}

/**
 * Scans streamed assistant text and thinking updates for repetition loops.
 *
 * Called by `bindGuards` on `message_update`.
 */
export function onMessageUpdateHook(
  options: Readonly<{
    controller: GuardController;
    event: MessageUpdateEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { controller, event, ctx } = options;
  const run = controller.activeRun;
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  if (!_isAssistantEventMessage(event.message)) {
    return;
  }
  run.setContext(ctx);
  if (run.getStopReason() !== undefined || isContextAborted(ctx)) {
    return;
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return;
  }
  if (run.repetition.matches({ message: event.message, final: false })) {
    run.markAssistantMessageMatched();
    run.stop("assistant-repetition");
  }
}

/**
 * Checks final assistant output and replaces final-only matches in place.
 *
 * Called by `bindGuards` on `message_end`.
 */
export function onMessageEndHook(
  options: Readonly<{
    controller: GuardController;
    event: MessageEndEvent;
    ctx: ExtensionContext;
  }>,
): MessageEndEventResult | undefined {
  const { controller, event, ctx } = options;
  const run = controller.activeRun;
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled() ||
    event.message.role !== "assistant"
  ) {
    return undefined;
  }
  run.setContext(ctx);
  if (
    event.message.stopReason === "error" ||
    event.message.stopReason === "aborted"
  ) {
    return undefined;
  }
  if (run.wasCurrentAssistantMessageMatched()) {
    return _buildAbortedAssistantReplacement(event.message);
  }
  if (run.getStopReason() !== undefined || isContextAborted(ctx)) {
    return undefined;
  }
  if (run.repetition.matches({ message: event.message, final: true })) {
    run.markAssistantMessageMatched();
    run.stop("assistant-repetition");
    return _buildAbortedAssistantReplacement(event.message);
  }
  return undefined;
}
