import { isRecord } from "../shared/fsNoFollow.ts";
import { asNonNegInt } from "./meterTypes.ts";
import type { MeterState, PiUsageRecord } from "./meterTypes.ts";

const GUARD_TEXT_RE =
  /loop-abort|repetition-loop-abort|read-dir-redirect|blocked repeated/i;

/** Checks a pi tool result content field for guard marker patterns. */
function _resultContainsGuardMarker(value: unknown): boolean {
  if (typeof value === "string") {
    return GUARD_TEXT_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      return _resultContainsGuardMarker(item);
    });
  }
  if (isRecord(value)) {
    return (
      _resultContainsGuardMarker(value["text"]) ||
      _resultContainsGuardMarker(value["content"]) ||
      _resultContainsGuardMarker(value["errorMessage"]) ||
      _resultContainsGuardMarker(value["reason"])
    );
  }
  return false;
}

/** Extracts validated pi `Usage` integers from a `message_end` message. */
function _extractPiUsage(
  message: Readonly<Record<string, unknown>>,
  afterDeliveryCut: boolean,
): PiUsageRecord | undefined {
  const usage = message["usage"];
  if (!isRecord(usage)) {
    return undefined;
  }
  const input = asNonNegInt(usage["input"]);
  const output = asNonNegInt(usage["output"]);
  const cacheRead = asNonNegInt(usage["cacheRead"] ?? 0);
  const cacheWrite = asNonNegInt(usage["cacheWrite"] ?? 0);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const stopReason =
    typeof message["stopReason"] === "string"
      ? message["stopReason"]
      : undefined;
  return { input, cacheRead, cacheWrite, output, stopReason, afterDeliveryCut };
}

/** Computes a deduplication key for an assistant `message_end` event. */
function _assistantMessageKey(
  state: MeterState,
  message: Readonly<Record<string, unknown>>,
): string {
  if (typeof message["id"] === "string" && message["id"].length > 0) {
    return `id:${message["id"]}`;
  }
  if (typeof message["timestamp"] === "number") {
    return `ts:${message["timestamp"]}`;
  }
  if (state.turnOrdinal > 0) {
    return `turn:${state.turnOrdinal}`;
  }
  return `seq:${state.assistantTurns + 1}`;
}

/** Records requested tool-call blocks on a finalized assistant message. */
function _recordRequestedToolCalls(state: MeterState, content: unknown): void {
  if (!Array.isArray(content)) {
    return;
  }
  const turnScope =
    state.turnOrdinal > 0 ? state.turnOrdinal : state.assistantTurns;
  content.forEach((block, index) => {
    if (isRecord(block) && block["type"] === "toolCall") {
      const rawId = block["id"];
      const callId =
        typeof rawId === "string" && rawId.length > 0
          ? rawId
          : `anon-${turnScope}-${index}`;
      state.requestedCallKeys.add(`${turnScope}:${callId}`);
    }
  });
}

/** Processes one finalized assistant `message_end` without keeping text. */
function _handleAssistantMessageEnd(
  state: MeterState,
  message: Readonly<Record<string, unknown>>,
): void {
  const stopReason = message["stopReason"];
  if (stopReason === "pending") {
    return;
  }
  const messageKey = _assistantMessageKey(state, message);
  if (state.seenAssistantKeys.has(messageKey)) {
    return;
  }
  state.seenAssistantKeys.add(messageKey);
  state.assistantTurns += 1;
  if (typeof stopReason === "string") {
    state.lastStopReason = stopReason;
  }
  if (stopReason === "error") {
    state.errors += 1;
  }
  if (
    stopReason === "aborted" &&
    _resultContainsGuardMarker(message["errorMessage"])
  ) {
    state.sawGuardAbort = true;
    state.guardCallKeys.add(`abort:${messageKey}`);
  }
  _recordRequestedToolCalls(state, message["content"]);
  const usage = _extractPiUsage(message, state.deliveryCut);
  if (usage !== undefined) {
    state.piAssistantUsages.push(usage);
  }
}

/** Returns the current turn-scoped key for a tool call ID. */
function _toolCallKey(state: MeterState, callId: string): string {
  const turnScope =
    state.turnOrdinal > 0 ? state.turnOrdinal : state.assistantTurns;
  return `${turnScope}:${callId}`;
}

/** Returns true iff `value` carries a structured `readDirRedirect` marker. */
function _hasReadDirRedirectDetails(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (
    value["readDirRedirect"] !== undefined &&
    value["readDirRedirect"] !== null
  ) {
    return true;
  }
  const nestedDetails = value["details"];
  return (
    isRecord(nestedDetails) && nestedDetails["readDirRedirect"] !== undefined
  );
}

/** Records a `tool_execution_start` against the same turn's request. */
function _handleToolStart(
  state: MeterState,
  event: Readonly<Record<string, unknown>>,
  callKey: string,
): void {
  if (!state.requestedCallKeys.has(callKey)) {
    state.toolAccountingInconsistent = true;
    return;
  }
  if (!state.blockedCallKeys.has(callKey)) {
    state.startedCallKeys.add(callKey);
    const toolName = event["toolName"];
    if (toolName === "edit" || toolName === "write") {
      state.editCallKeys.add(callKey);
    }
  }
}

/** Records a `tool_execution_end` against the same turn's request. */
function _handleToolEnd(
  state: MeterState,
  event: Readonly<Record<string, unknown>>,
  callKey: string,
): void {
  if (!state.requestedCallKeys.has(callKey)) {
    state.toolAccountingInconsistent = true;
    return;
  }
  const blockedBeforeExec = event["durationMs"] === undefined;
  if (!blockedBeforeExec && !state.startedCallKeys.has(callKey)) {
    state.toolAccountingInconsistent = true;
  }
  state.endedCallKeys.add(callKey);
  if (event["isError"] === true) {
    state.failedCallKeys.add(callKey);
  }
  if (blockedBeforeExec) {
    state.blockedCallKeys.add(callKey);
    state.startedCallKeys.delete(callKey);
    state.editCallKeys.delete(callKey);
  }
  if (
    blockedBeforeExec ||
    _resultContainsGuardMarker(event["result"]) ||
    _hasReadDirRedirectDetails(event["result"]) ||
    _hasReadDirRedirectDetails(event["details"])
  ) {
    state.guardCallKeys.add(`tool:${callKey}`);
  }
}

/** Handles `tool_execution_start` and `tool_execution_end` for pi 1.8.0. */
function _handleToolEvent(
  state: MeterState,
  event: Readonly<Record<string, unknown>>,
): void {
  const type = event["type"];
  const rawId = event["toolCallId"];
  const callId =
    typeof rawId === "string" && rawId.length > 0 ? rawId : undefined;
  if (callId === undefined) {
    state.toolAccountingInconsistent = true;
    return;
  }
  const callKey = _toolCallKey(state, callId);
  if (type === "tool_execution_start") {
    _handleToolStart(state, event, callKey);
    return;
  }
  if (type === "tool_execution_end") {
    _handleToolEnd(state, event, callKey);
  }
}

/** Handles `agent_end`, `agent_settled`, compaction, and fault events. */
function _handleLifecycleEvent(
  state: MeterState,
  event: Readonly<Record<string, unknown>>,
): void {
  const type = event["type"];
  if (type === "compaction_start") {
    state.compactionStarts += 1;
    state.compactionInProgress = true;
    return;
  }
  if (type === "compaction_end") {
    state.compactionInProgress = false;
    state.compactionEnds += 1;
    return;
  }
  if (type === "agent_end" || type === "agent_settled") {
    state.sawTerminalAgentEvent = true;
    if (type === "agent_settled" && event["aborted"] === true) {
      state.sawAgentSettledAborted = true;
    }
    if (type === "agent_end" && Array.isArray(event["messages"])) {
      state.agentEndAssistantCount = event["messages"].filter((entry) => {
        return isRecord(entry) && entry["role"] === "assistant";
      }).length;
    }
    return;
  }
  if (type === "error") {
    state.errors += 1;
    return;
  }
  if (type === "guard_abort") {
    state.sawGuardAbort = true;
    state.guardCallKeys.add(`guard_abort:${state.guardCallKeys.size + 1}`);
    return;
  }
  if (type === "event_dropped") {
    state.droppedEvents = true;
  }
}

/** Handles a `message_end` event for assistant or `toolResult` messages. */
function _handleMessageEndEvent(state: MeterState, message: unknown): void {
  if (!isRecord(message)) {
    return;
  }
  if (message["role"] === "assistant") {
    _handleAssistantMessageEnd(state, message);
    return;
  }
  if (message["role"] === "toolResult") {
    const callId = message["toolCallId"];
    if (typeof callId !== "string" || callId.length === 0) {
      state.toolAccountingInconsistent = true;
      return;
    }
    const callKey = _toolCallKey(state, callId);
    if (!state.requestedCallKeys.has(callKey)) {
      state.toolAccountingInconsistent = true;
      return;
    }
    if (message["isError"] === true) {
      state.failedCallKeys.add(callKey);
    }
    if (
      _resultContainsGuardMarker(message["content"]) ||
      _hasReadDirRedirectDetails(message["details"])
    ) {
      state.guardCallKeys.add(`tool:${callKey}`);
    }
  }
}

/** Parses one JSONL line from pi's stdout stream without storing content. */
export function consumePiEventLine(state: MeterState, line: string): void {
  const trimmed = line.trim();
  if (trimmed === "") {
    return;
  }
  state.sawPiEvents = true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.streamCorrupted = true;
    return;
  }
  if (!isRecord(parsed) || typeof parsed["type"] !== "string") {
    state.streamCorrupted = true;
    return;
  }
  const type = parsed["type"];
  if (type === "turn_start") {
    state.turnOrdinal += 1;
    state.turnStarts += 1;
    return;
  }
  if (type === "message_end") {
    _handleMessageEndEvent(state, parsed["message"]);
    return;
  }
  if (type === "tool_execution_start" || type === "tool_execution_end") {
    _handleToolEvent(state, parsed);
    return;
  }
  _handleLifecycleEvent(state, parsed);
}
