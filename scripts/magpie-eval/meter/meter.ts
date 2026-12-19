import { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import {
  canonicalizeJson,
  extractWireFingerprint,
  OMITTED_REQUEST_FIELDS,
  sha256Hex,
} from "../baseline/baseline.ts";
import type {
  PromptSectionName,
  SectionFingerprint,
} from "../baseline/baseline.ts";
import { EXECUTION_SCHEMA } from "../evidence/schemas.ts";
import type {
  Execution,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import { parseStrictUniqueJson } from "../relay/relay.ts";
import type {
  RelayRequestByteEvent,
  RelayRequestEndEvent,
  RelayRequestStartEvent,
} from "../relay/relay.ts";

const TOOL_NAME_SCHEMA = z.enum([
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
]);

const SIGNAL_SCHEMA = z.enum([
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGABRT",
]);

type ToolName = z.infer<typeof TOOL_NAME_SCHEMA>;
type OmittedField = (typeof OMITTED_REQUEST_FIELDS)[number];
type SignalName = z.infer<typeof SIGNAL_SCHEMA>;

/** Options accepted by `measureInitial` and `createMeter`. */
export type MeasureInitialOptions = {
  arm?: Arm;
  packageDir?: string;
  cwd?: string;
};

/** Fingerprint of one serialized tool schema on the first request. */
export type InitialToolFingerprint = {
  name: ToolName;
  sha256: string;
  bytes: number;
};

/** Content-free first-request measurements matching `Resource` fields. */
export type InitialInput = {
  systemPromptSha256: string;
  systemPromptBytes: number;
  toolsSha256: string;
  toolsTotalBytes: number;
  sectionFingerprints: SectionFingerprint[];
  toolFingerprints: InitialToolFingerprint[];
  resourceByteCounts: {
    systemPromptBytes: number;
    toolsTotalBytes: number;
    addendumBytes: number;
    totalBytes: number;
  };
  effectiveRequestDefaults: {
    model: "inkling-2-mini-128k";
    stream: true;
    streamIncludeUsage: true;
    store: false;
    maxTokens: 32768;
  };
  omittedRequestFields: OmittedField[];
  taskBytes: number;
};

/** Process lifecycle facts reported by the supervisor before `finish()`. */
export type ProcessExitInfo = {
  exitCode: number | null;
  signal: SignalName | null;
  supervisorTimeout: boolean;
  nativeTimeout: boolean;
  stopConfirmed: boolean;
  drainFailed?: boolean;
  transportError?: boolean;
  launchError?: boolean;
};

/** Authoritative per-slot relay and pi JSON event accounting meter. */
export type Meter = {
  begin: (body: Uint8Array) => void;
  observe: (chunk: Uint8Array) => void;
  onRequestStart: (event: Readonly<RelayRequestStartEvent>) => void;
  onRequestBytes: (event: Readonly<RelayRequestByteEvent>) => void;
  onRequestEnd: (event: Readonly<RelayRequestEndEvent>) => void;
  markDeliveryCut: () => void;
  event: (line: string) => void;
  recordProcessExit: (info: Readonly<ProcessExitInfo>) => void;
  initial: () => InitialInput;
  finish: () => Execution;
  isComplete: () => boolean;
  getFailureReasons: () => ReasonCode[];
};

type UpstreamUsageRecord = {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number | undefined;
  cacheWriteTokens: number | undefined;
};

type PiUsageRecord = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  stopReason: string | undefined;
  afterDeliveryCut: boolean;
};

type RequestTracker = {
  ordinal: number;
  isCompaction: boolean;
  decoder: TextDecoder;
  lineBuffer: string;
  sseDataLines: string[];
  currentSseEvent: string | undefined;
  rawJsonChunks: string[];
  sawSsePrefix: boolean;
  sawDoneMarker: boolean;
  sawMalformedFrame: boolean;
  sawStreamError: boolean;
  finalUsage: UpstreamUsageRecord | undefined;
  statusCode: number | undefined;
  interrupted: boolean;
  drained: boolean;
  drainFailed: boolean;
  error: boolean;
  closed: boolean;
};

type MeterState = {
  arm: Arm;
  options: Readonly<MeasureInitialOptions>;
  initialInput: InitialInput | undefined;
  initialError: boolean;
  deliveryCut: boolean;
  requests: RequestTracker[];
  activeRequest: RequestTracker | undefined;
  deliveredBytes: number;
  sawPiEvents: boolean;
  streamCorrupted: boolean;
  droppedEvents: boolean;
  turnOrdinal: number;
  turnStarts: number;
  compactionStarts: number;
  compactionEnds: number;
  compactionInProgress: boolean;
  seenAssistantKeys: Set<string>;
  assistantTurns: number;
  lastStopReason: string | undefined;
  sawGuardAbort: boolean;
  sawTerminalAgentEvent: boolean;
  sawAgentSettledAborted: boolean;
  agentEndAssistantCount: number | undefined;
  piAssistantUsages: PiUsageRecord[];
  requestedCallKeys: Set<string>;
  startedCallKeys: Set<string>;
  endedCallKeys: Set<string>;
  blockedCallKeys: Set<string>;
  failedCallKeys: Set<string>;
  guardCallKeys: Set<string>;
  editCallKeys: Set<string>;
  toolAccountingInconsistent: boolean;
  errors: number;
  lastBeginBodyRef: Uint8Array | undefined;
  lastObserveChunkRef: Uint8Array | undefined;
  lastObserveDelivered: boolean;
  processExit: ProcessExitInfo | undefined;
  lastFailureReasons: ReasonCode[];
};

const GUARD_TEXT_RE =
  /loop-abort|repetition-loop-abort|read-dir-redirect|blocked repeated/i;

/** Returns a valid non-negative integer or `undefined`. */
function _asNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : undefined;
}

/** Measures UTF-8 byte length of the first user message without retaining it. */
function _measureTaskBytes(request: unknown): number {
  if (typeof request !== "object" || request === null) {
    throw new Error("Initial request must be a JSON object.");
  }
  const messages = (request as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length < 2) {
    throw new Error("Initial request must contain system and user messages.");
  }
  const userMessage = messages[1] as { role?: unknown; content?: unknown };
  if (userMessage.role !== "user") {
    throw new Error("Initial request second message must be user role.");
  }
  if (typeof userMessage.content === "string") {
    return Buffer.byteLength(userMessage.content, "utf8");
  }
  if (Array.isArray(userMessage.content)) {
    const allTextParts = userMessage.content.every((part) => {
      return (
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      );
    });
    if (allTextParts) {
      return userMessage.content.reduce((sum, part) => {
        return sum + Buffer.byteLength((part as { text: string }).text, "utf8");
      }, 0);
    }
  }
  return Buffer.byteLength(canonicalizeJson(userMessage.content), "utf8");
}

/** Assembles the content-free `InitialInput` summary from a wire fingerprint. */
function _assembleInitialInput(
  wire: ReturnType<typeof extractWireFingerprint>,
  parsed: unknown,
): InitialInput {
  const toolFingerprints = wire.tools.map((tool) => {
    return {
      name: TOOL_NAME_SCHEMA.parse(tool.name),
      sha256: tool.sha256,
      bytes: tool.bytes,
    };
  });
  const toolsTotalBytes = toolFingerprints.reduce((sum, tool) => {
    return sum + tool.bytes;
  }, 0);
  const addendumSection = wire.systemPrompt.sections.find((sec) => {
    return sec.name === ("addendum" as PromptSectionName);
  });
  const rawRecord = parsed as Record<string, unknown>;
  const omittedRequestFields = OMITTED_REQUEST_FIELDS.filter((field) => {
    return !Object.prototype.hasOwnProperty.call(rawRecord, field);
  });
  return {
    systemPromptSha256: wire.systemPrompt.sha256,
    systemPromptBytes: wire.systemPrompt.bytes,
    toolsSha256: sha256Hex(canonicalizeJson(toolFingerprints)),
    toolsTotalBytes,
    sectionFingerprints: wire.systemPrompt.sections,
    toolFingerprints,
    resourceByteCounts: {
      systemPromptBytes: wire.systemPrompt.bytes,
      toolsTotalBytes,
      addendumBytes: addendumSection?.bytes ?? 0,
      totalBytes: wire.systemPrompt.bytes + toolsTotalBytes,
    },
    effectiveRequestDefaults: {
      model: wire.requestFields.model,
      stream: wire.requestFields.stream,
      streamIncludeUsage: wire.requestFields.stream_options.include_usage,
      store: wire.requestFields.store,
      maxTokens: wire.requestFields.max_tokens,
    },
    omittedRequestFields,
    taskBytes: _measureTaskBytes(parsed),
  };
}

/**
 * Extracts content-free initial-request measurements (hashes, byte counts,
 * defaults, omissions, and task bytes) without retaining any prompt text.
 *
 * @param body Raw UTF-8 JSON bytes of the first chat-completion request.
 * @param options Optional arm and declared path substitutions.
 * @returns Validated `InitialInput` summary.
 */
export function measureInitial(
  body: Uint8Array,
  options: Readonly<MeasureInitialOptions> = {},
): InitialInput {
  const parsed = parseStrictUniqueJson(body);
  const wire = extractWireFingerprint({
    arm: options.arm ?? "bare-pi",
    request: parsed,
    packageDir: options.packageDir,
    cwd: options.cwd,
  });
  return _assembleInitialInput(wire, parsed);
}

/** Extracts final upstream usage integers from one parsed SSE/JSON object. */
function _extractUpstreamUsage(
  payload: unknown,
): UpstreamUsageRecord | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const usage = (payload as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) {
    return undefined;
  }
  const rec = usage as Record<string, unknown>;
  const promptTokens = _asNonNegInt(rec["prompt_tokens"]);
  const completionTokens = _asNonNegInt(rec["completion_tokens"]);
  if (promptTokens === undefined || completionTokens === undefined) {
    return undefined;
  }
  const details = rec["prompt_tokens_details"];
  const det =
    typeof details === "object" && details !== null
      ? (details as Record<string, unknown>)
      : {};
  const cachedTokens = _asNonNegInt(
    det["cached_tokens"] ??
      det["prompt_cache_hit_tokens"] ??
      rec["cached_tokens"] ??
      rec["prompt_cache_hit_tokens"],
  );
  const cacheWriteTokens = _asNonNegInt(
    det["cache_write_tokens"] ??
      det["cache_creation_input_tokens"] ??
      rec["cache_write_tokens"] ??
      rec["cache_creation_input_tokens"],
  );
  return { promptTokens, completionTokens, cachedTokens, cacheWriteTokens };
}

/** Returns true iff an SSE payload or event name signals an in-band error. */
function _isInBandErrorPayload(
  payload: Readonly<Record<string, unknown>>,
  sseEvent: string | undefined,
): boolean {
  if (sseEvent === "error") {
    return true;
  }
  if (payload["error"] !== undefined && payload["error"] !== null) {
    return true;
  }
  return payload["type"] === "error";
}

/** Returns true iff a chat delta/message carries newly generated content. */
function _chunkObjectHasGeneratedContent(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  const nonEmptyStringKeys = [
    "content",
    "reasoning",
    "reasoning_content",
    "thinking",
    "refusal",
  ] as const;
  if (
    nonEmptyStringKeys.some((key) => {
      const entry = obj[key];
      return typeof entry === "string" && entry.length > 0;
    })
  ) {
    return true;
  }
  if (Array.isArray(obj["content"]) && obj["content"].length > 0) {
    return true;
  }
  if (Array.isArray(obj["tool_calls"]) && obj["tool_calls"].length > 0) {
    return true;
  }
  return obj["function_call"] !== undefined && obj["function_call"] !== null;
}

/** Returns true iff an SSE/JSON completion chunk contains generated content. */
function _payloadHasGeneratedContent(
  payload: Readonly<Record<string, unknown>>,
): boolean {
  if (typeof payload["text"] === "string" && payload["text"].length > 0) {
    return true;
  }
  const choices = payload["choices"];
  if (!Array.isArray(choices)) {
    return false;
  }
  return choices.some((choice) => {
    if (typeof choice !== "object" || choice === null) {
      return false;
    }
    const rec = choice as Record<string, unknown>;
    return (
      _chunkObjectHasGeneratedContent(rec["delta"]) ||
      _chunkObjectHasGeneratedContent(rec["message"]) ||
      (typeof rec["text"] === "string" && rec["text"].length > 0)
    );
  });
}

/** Updates usage/error state for one parsed SSE/JSON object payload. */
function _applyParsedSseRecord(
  tracker: RequestTracker,
  rec: Readonly<Record<string, unknown>>,
  sseEvent: string | undefined,
): void {
  if (_isInBandErrorPayload(rec, sseEvent)) {
    tracker.sawStreamError = true;
    tracker.finalUsage = undefined;
    return;
  }
  if (tracker.sawMalformedFrame || tracker.sawStreamError) {
    return;
  }
  const usage = _extractUpstreamUsage(rec);
  if (usage !== undefined) {
    tracker.finalUsage = usage;
    return;
  }
  if (tracker.finalUsage !== undefined && _payloadHasGeneratedContent(rec)) {
    tracker.finalUsage = undefined;
  }
}

/** Parses one SSE/JSON payload, rejecting errors and invalidating interim usage. */
function _consumeSseDataPayload(
  tracker: RequestTracker,
  rawData: string,
): void {
  const sseEvent = tracker.currentSseEvent;
  tracker.currentSseEvent = undefined;
  const trimmed = rawData.trim();
  if (trimmed === "" || trimmed === "[DONE]") {
    if (sseEvent === "error") {
      tracker.sawStreamError = true;
      tracker.finalUsage = undefined;
    }
    if (trimmed === "[DONE]") {
      tracker.sawDoneMarker = true;
    }
    return;
  }
  if (tracker.sawDoneMarker) {
    tracker.sawMalformedFrame = true;
    tracker.finalUsage = undefined;
    return;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      tracker.sawMalformedFrame = true;
      tracker.finalUsage = undefined;
      return;
    }
    _applyParsedSseRecord(tracker, parsed as Record<string, unknown>, sseEvent);
  } catch {
    tracker.sawMalformedFrame = true;
    tracker.finalUsage = undefined;
  }
}

/** Flushes accumulated `data:` lines for one SSE event boundary. */
function _flushSseEvent(tracker: RequestTracker): void {
  if (tracker.sseDataLines.length === 0) {
    if (tracker.currentSseEvent === "error") {
      tracker.sawStreamError = true;
      tracker.finalUsage = undefined;
    }
    tracker.currentSseEvent = undefined;
    return;
  }
  const joined = tracker.sseDataLines.join("\n");
  tracker.sseDataLines = [];
  _consumeSseDataPayload(tracker, joined);
}

/** Processes one decoded line from an upstream response stream. */
function _processUpstreamLine(tracker: RequestTracker, rawLine: string): void {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line === "") {
    _flushSseEvent(tracker);
    return;
  }
  if (line.startsWith("data:")) {
    tracker.sawSsePrefix = true;
    const rest = line.slice(5);
    tracker.sseDataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    return;
  }
  if (line.startsWith("event:")) {
    tracker.sawSsePrefix = true;
    tracker.currentSseEvent = line.slice(6).trim().toLowerCase();
    return;
  }
  if (
    line.startsWith(":") ||
    line.startsWith("id:") ||
    line.startsWith("retry:")
  ) {
    tracker.sawSsePrefix = true;
    return;
  }
  if (tracker.sawSsePrefix) {
    tracker.sawMalformedFrame = true;
    tracker.finalUsage = undefined;
    return;
  }
  if (tracker.rawJsonChunks.length < 32) {
    tracker.rawJsonChunks.push(line);
  }
}

/** Feeds streamed bytes through the request's UTF-8 decoder and line splitter. */
function _feedRequestBytes(
  tracker: RequestTracker,
  chunk: Uint8Array,
  flush: boolean,
): void {
  const text = tracker.decoder.decode(chunk, { stream: !flush });
  if (text.length > 0) {
    tracker.lineBuffer += text;
    const parts = tracker.lineBuffer.split("\n");
    tracker.lineBuffer = parts.pop() ?? "";
    parts.forEach((line) => {
      _processUpstreamLine(tracker, line);
    });
  }
  if (flush) {
    if (tracker.lineBuffer.length > 0) {
      _processUpstreamLine(tracker, tracker.lineBuffer);
      tracker.lineBuffer = "";
    }
    _flushSseEvent(tracker);
    if (!tracker.sawSsePrefix && tracker.rawJsonChunks.length > 0) {
      _consumeSseDataPayload(tracker, tracker.rawJsonChunks.join("\n"));
      tracker.rawJsonChunks = [];
    }
  }
}

/** Detects whether a request body is a compaction request (no tools or compaction active). */
function _isCompactionBody(
  body: Uint8Array,
  compactionInProgress: boolean,
): boolean {
  if (compactionInProgress) {
    return true;
  }
  try {
    const parsed = parseStrictUniqueJson(body);
    if (typeof parsed === "object" && parsed !== null) {
      const tools = (parsed as { tools?: unknown }).tools;
      return !Array.isArray(tools) || tools.length === 0;
    }
  } catch {
    return false;
  }
  return false;
}

/** Starts tracking a new upstream request ordinal and measures the first request. */
function _startTrackedRequest(
  state: MeterState,
  body: Uint8Array,
  ordinalOverride?: number,
): void {
  if (state.activeRequest !== undefined && !state.activeRequest.closed) {
    _feedRequestBytes(state.activeRequest, new Uint8Array(0), true);
    state.activeRequest.closed = true;
  }
  const ordinal = ordinalOverride ?? state.requests.length + 1;
  if (ordinal === 1 && state.initialInput === undefined) {
    try {
      state.initialInput = measureInitial(body, {
        ...state.options,
        arm: state.arm,
      });
    } catch {
      state.initialError = true;
    }
  }
  const tracker: RequestTracker = {
    ordinal,
    isCompaction:
      ordinal > 1 && _isCompactionBody(body, state.compactionInProgress),
    decoder: new TextDecoder("utf-8", { fatal: false }),
    lineBuffer: "",
    sseDataLines: [],
    currentSseEvent: undefined,
    rawJsonChunks: [],
    sawSsePrefix: false,
    sawDoneMarker: false,
    sawMalformedFrame: false,
    sawStreamError: false,
    finalUsage: undefined,
    statusCode: undefined,
    interrupted: false,
    drained: false,
    drainFailed: false,
    error: false,
    closed: false,
  };
  state.requests.push(tracker);
  state.activeRequest = tracker;
}

/** Extracts text from a pi tool result content field for guard marker detection. */
function _resultContainsGuardMarker(value: unknown): boolean {
  if (typeof value === "string") {
    return GUARD_TEXT_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      return _resultContainsGuardMarker(item);
    });
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    return (
      _resultContainsGuardMarker(rec["text"]) ||
      _resultContainsGuardMarker(rec["content"]) ||
      _resultContainsGuardMarker(rec["errorMessage"]) ||
      _resultContainsGuardMarker(rec["reason"])
    );
  }
  return false;
}

/** Extracts validated pi `Usage` integers from a `message_end` assistant message. */
function _extractPiUsage(
  message: Record<string, unknown>,
  afterDeliveryCut: boolean,
): PiUsageRecord | undefined {
  const usage = message["usage"];
  if (typeof usage !== "object" || usage === null) {
    return undefined;
  }
  const rec = usage as Record<string, unknown>;
  const input = _asNonNegInt(rec["input"]);
  const output = _asNonNegInt(rec["output"]);
  const cacheRead = _asNonNegInt(rec["cacheRead"] ?? 0);
  const cacheWrite = _asNonNegInt(rec["cacheWrite"] ?? 0);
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
  message: Record<string, unknown>,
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

/** Records requested tool-call blocks on a finalized assistant message once per turn/id. */
function _recordRequestedToolCalls(state: MeterState, content: unknown): void {
  if (!Array.isArray(content)) {
    return;
  }
  const turnScope =
    state.turnOrdinal > 0 ? state.turnOrdinal : state.assistantTurns;
  content.forEach((block, index) => {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>)["type"] === "toolCall"
    ) {
      const rawId = (block as Record<string, unknown>)["id"];
      const callId =
        typeof rawId === "string" && rawId.length > 0
          ? rawId
          : `anon-${turnScope}-${index}`;
      state.requestedCallKeys.add(`${turnScope}:${callId}`);
    }
  });
}

/** Processes one finalized assistant `message_end` event without retaining text. */
function _handleAssistantMessageEnd(
  state: MeterState,
  message: Record<string, unknown>,
): void {
  const stopReason = message["stopReason"];
  if (stopReason === "pending") {
    return;
  }
  const msgKey = _assistantMessageKey(state, message);
  if (state.seenAssistantKeys.has(msgKey)) {
    return;
  }
  state.seenAssistantKeys.add(msgKey);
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
    state.guardCallKeys.add(`abort:${msgKey}`);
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

/** Returns true iff `value` carries a structured `readDirRedirect` guard marker. */
function _hasReadDirRedirectDetails(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (rec["readDirRedirect"] !== undefined && rec["readDirRedirect"] !== null) {
    return true;
  }
  const nestedDetails = rec["details"];
  return (
    typeof nestedDetails === "object" &&
    nestedDetails !== null &&
    (nestedDetails as Record<string, unknown>)["readDirRedirect"] !== undefined
  );
}

/** Records a `tool_execution_start` strictly against the same turn's request. */
function _handleToolStart(
  state: MeterState,
  event: Record<string, unknown>,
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

/** Records a `tool_execution_end` strictly against the same turn's request. */
function _handleToolEnd(
  state: MeterState,
  event: Record<string, unknown>,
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

/** Handles `tool_execution_start` and `tool_execution_end` events accurately for pi 1.8.0. */
function _handleToolEvent(
  state: MeterState,
  event: Record<string, unknown>,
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

/** Handles `agent_end`, `agent_settled`, `compaction_*`, and explicit fault/guard events. */
function _handleLifecycleEvent(
  state: MeterState,
  event: Record<string, unknown>,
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
      state.agentEndAssistantCount = event["messages"].filter((msg) => {
        return (
          typeof msg === "object" &&
          msg !== null &&
          (msg as Record<string, unknown>)["role"] === "assistant"
        );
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
  if (typeof message !== "object" || message === null) {
    return;
  }
  const msg = message as Record<string, unknown>;
  if (msg["role"] === "assistant") {
    _handleAssistantMessageEnd(state, msg);
    return;
  }
  if (msg["role"] === "toolResult") {
    const callId = msg["toolCallId"];
    if (typeof callId !== "string" || callId.length === 0) {
      state.toolAccountingInconsistent = true;
      return;
    }
    const callKey = _toolCallKey(state, callId);
    if (!state.requestedCallKeys.has(callKey)) {
      state.toolAccountingInconsistent = true;
      return;
    }
    if (msg["isError"] === true) {
      state.failedCallKeys.add(callKey);
    }
    if (
      _resultContainsGuardMarker(msg["content"]) ||
      _hasReadDirRedirectDetails(msg["details"])
    ) {
      state.guardCallKeys.add(`tool:${callKey}`);
    }
  }
}

/** Parses one JSONL line from pi's stdout event stream without storing content. */
function _consumePiEventLine(state: MeterState, line: string): void {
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
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>)["type"] !== "string"
  ) {
    state.streamCorrupted = true;
    return;
  }
  const event = parsed as Record<string, unknown>;
  const type = event["type"];
  if (type === "turn_start") {
    state.turnOrdinal += 1;
    state.turnStarts += 1;
    return;
  }
  if (type === "message_end") {
    _handleMessageEndEvent(state, event["message"]);
    return;
  }
  if (type === "tool_execution_start" || type === "tool_execution_end") {
    _handleToolEvent(state, event);
    return;
  }
  _handleLifecycleEvent(state, event);
}

type TokenAccountingSummary = {
  firstPromptTokens: ObservedCount;
  inputTokens: ObservedCount;
  cacheReadTokens: ObservedCount;
  cacheWriteTokens: ObservedCount;
  outputTokens: ObservedCount;
  hasConflict: boolean;
  missingUsage: boolean;
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
};

type ReconciledRequestResult =
  | {
      ok: true;
      promptTotal: number;
      input: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
    }
  | { ok: false };

/** Returns true iff a pi assistant usage record matches authoritative upstream counts. */
function _matchesPiUsage(
  upstream: Readonly<UpstreamUsageRecord>,
  piUsage: Readonly<PiUsageRecord>,
): boolean {
  const piPromptTotal = piUsage.input + piUsage.cacheRead + piUsage.cacheWrite;
  if (
    piPromptTotal !== upstream.promptTokens ||
    piUsage.output !== upstream.completionTokens
  ) {
    return false;
  }
  if (
    upstream.cachedTokens !== undefined &&
    upstream.cachedTokens !== piUsage.cacheRead
  ) {
    return false;
  }
  if (
    upstream.cacheWriteTokens !== undefined &&
    upstream.cacheWriteTokens !== piUsage.cacheWrite
  ) {
    return false;
  }
  return true;
}

/** Reconciles one upstream request's usage with an optional aligned pi usage. */
function _reconcileSingleRequest(
  upstream: Readonly<UpstreamUsageRecord>,
  piUsage: Readonly<PiUsageRecord> | undefined,
): ReconciledRequestResult {
  const upCached = upstream.cachedTokens ?? 0;
  const upWrite = upstream.cacheWriteTokens ?? 0;
  if (upCached + upWrite > upstream.promptTokens) {
    return { ok: false };
  }
  if (piUsage === undefined) {
    return {
      ok: true,
      promptTotal: upstream.promptTokens,
      input: upstream.promptTokens - upCached - upWrite,
      cacheRead: upCached,
      cacheWrite: upWrite,
      output: upstream.completionTokens,
    };
  }
  if (!_matchesPiUsage(upstream, piUsage)) {
    return { ok: false };
  }
  return {
    ok: true,
    promptTotal: upstream.promptTokens,
    input: piUsage.input,
    cacheRead: piUsage.cacheRead,
    cacheWrite: piUsage.cacheWrite,
    output: upstream.completionTokens,
  };
}

/** Builds an all-unknown `TokenAccountingSummary` for a given fault reason. */
function _unknownTokenSummary(options: {
  reason: "unobserved" | "provider_omitted" | "drain_failed" | "stream_dropped";
  hasConflict: boolean;
  missingUsage: boolean;
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
}): TokenAccountingSummary {
  const unknown: ObservedCount = { status: "unknown", reason: options.reason };
  return {
    firstPromptTokens: unknown,
    inputTokens: unknown,
    cacheReadTokens: unknown,
    cacheWriteTokens: unknown,
    outputTokens: unknown,
    hasConflict: options.hasConflict,
    missingUsage: options.missingUsage,
    anyDrainFailed: options.anyDrainFailed,
    anyTransportError: options.anyTransportError,
    anyMalformedFrame: options.anyMalformedFrame,
  };
}

type ReconciledTotals = {
  firstPrompt: number;
  totalInput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalOutput: number;
  missingUsage: boolean;
  hasConflict: boolean;
};

/** Returns true iff one tracked upstream request ended cleanly with final usage. */
function _hasAuthoritativeFinalUsage(req: Readonly<RequestTracker>): boolean {
  if (
    req.drainFailed ||
    req.error ||
    req.sawStreamError ||
    req.sawMalformedFrame ||
    req.finalUsage === undefined
  ) {
    return false;
  }
  return !req.sawSsePrefix || req.sawDoneMarker;
}

/**
 * Returns true iff `piUsage` is an unpopulated 0/0 error/aborted `message_end`
 * emitted by `pi` after `deliveryCut` severed downstream delivery.
 */
function _isPostCutZeroErrorUsage(piUsage: Readonly<PiUsageRecord>): boolean {
  const isErrorOrAborted =
    piUsage.stopReason === "error" || piUsage.stopReason === "aborted";
  const isZeroUsage =
    piUsage.input === 0 &&
    piUsage.cacheRead === 0 &&
    piUsage.cacheWrite === 0 &&
    piUsage.output === 0;
  return piUsage.afterDeliveryCut && isErrorOrAborted && isZeroUsage;
}

/**
 * Returns `undefined` when an interrupted, cleanly drained request with
 * validated terminal upstream usage aligns with a post-cut 0/0 error/aborted
 * `message_end` emitted by `pi` before cgroup freeze.
 */
function _resolveReconcilePiUsage(
  req: Readonly<RequestTracker>,
  alignedPi: Readonly<PiUsageRecord> | undefined,
): Readonly<PiUsageRecord> | undefined {
  if (
    _hasAuthoritativeFinalUsage(req) &&
    req.interrupted &&
    req.drained &&
    alignedPi !== undefined &&
    _isPostCutZeroErrorUsage(alignedPi)
  ) {
    return undefined;
  }
  return alignedPi;
}

/** Sums reconciled per-request token counts across all tracked upstream requests. */
function _sumReconciledRequests(state: MeterState): ReconciledTotals {
  let piCursor = 0;
  const totals: ReconciledTotals = {
    firstPrompt: 0,
    totalInput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalOutput: 0,
    missingUsage: false,
    hasConflict: false,
  };
  state.requests.forEach((req, idx) => {
    const alignedPi =
      !req.isCompaction && piCursor < state.piAssistantUsages.length
        ? state.piAssistantUsages[piCursor++]
        : undefined;
    if (!_hasAuthoritativeFinalUsage(req)) {
      totals.missingUsage = true;
      return;
    }
    const reconciled = _reconcileSingleRequest(
      req.finalUsage!,
      _resolveReconcilePiUsage(req, alignedPi),
    );
    if (!reconciled.ok) {
      totals.hasConflict = true;
      return;
    }
    if (idx === 0) {
      totals.firstPrompt = reconciled.promptTotal;
    }
    totals.totalInput += reconciled.input;
    totals.totalCacheRead += reconciled.cacheRead;
    totals.totalCacheWrite += reconciled.cacheWrite;
    totals.totalOutput += reconciled.output;
  });
  const trailingPi = state.piAssistantUsages.slice(piCursor);
  if (
    trailingPi.some((entry) => {
      return !(state.deliveryCut && _isPostCutZeroErrorUsage(entry));
    })
  ) {
    totals.hasConflict = true;
  }
  return totals;
}

/** Collects stream-level transport, drain, and frame-truncation failure flags. */
function _collectStreamFaultFlags(state: Readonly<MeterState>): {
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
} {
  const anyDrainFailed =
    state.processExit?.drainFailed === true ||
    state.requests.some((req) => {
      return req.drainFailed;
    });
  const anyTransportError =
    state.processExit?.transportError === true ||
    state.requests.some((req) => {
      return req.error || req.sawStreamError;
    });
  const anyMalformedFrame = state.requests.some((req) => {
    return (
      req.sawMalformedFrame ||
      (req.sawSsePrefix && req.finalUsage !== undefined && !req.sawDoneMarker)
    );
  });
  return { anyDrainFailed, anyTransportError, anyMalformedFrame };
}

/** Picks the canonical unknown-token reason when token accounting is incomplete. */
function _resolveUnknownTokenReason(
  flags: Readonly<{
    anyDrainFailed: boolean;
    anyTransportError: boolean;
    anyMalformedFrame: boolean;
  }>,
  missingUsage: boolean,
): "drain_failed" | "stream_dropped" | "provider_omitted" | "unobserved" {
  if (flags.anyDrainFailed) {
    return "drain_failed";
  }
  if (flags.anyTransportError || flags.anyMalformedFrame) {
    return "stream_dropped";
  }
  return missingUsage ? "provider_omitted" : "unobserved";
}

/** Reconciles all relay requests against pi assistant `message_end` usages. */
function _reconcileTokenAccounting(state: MeterState): TokenAccountingSummary {
  const flags = _collectStreamFaultFlags(state);
  if (state.requests.length === 0) {
    return _unknownTokenSummary({
      reason: _resolveUnknownTokenReason(flags, false),
      hasConflict: state.piAssistantUsages.length > 0,
      missingUsage: true,
      ...flags,
    });
  }
  const summed = _sumReconciledRequests(state);
  if (
    summed.missingUsage ||
    summed.hasConflict ||
    flags.anyDrainFailed ||
    flags.anyTransportError ||
    flags.anyMalformedFrame
  ) {
    return _unknownTokenSummary({
      reason: _resolveUnknownTokenReason(flags, summed.missingUsage),
      hasConflict: summed.hasConflict,
      missingUsage: summed.missingUsage,
      ...flags,
    });
  }
  const ok = summed as ReconciledTotals;
  return {
    firstPromptTokens: { status: "observed", value: ok.firstPrompt },
    inputTokens: { status: "observed", value: ok.totalInput },
    cacheReadTokens: { status: "observed", value: ok.totalCacheRead },
    cacheWriteTokens: { status: "observed", value: ok.totalCacheWrite },
    outputTokens: { status: "observed", value: ok.totalOutput },
    hasConflict: false,
    missingUsage: false,
    anyDrainFailed: false,
    anyTransportError: false,
    anyMalformedFrame: false,
  };
}

/** Resolves terminal reasons driven directly by process exit or timeouts. */
function _resolveProcessExitTerminalReason(
  exit: Readonly<ProcessExitInfo> | undefined,
): Execution["terminalReason"] | undefined {
  if (exit?.launchError === true) {
    return "launch_error";
  }
  if (exit?.transportError === true) {
    return "transport_error";
  }
  if (exit?.supervisorTimeout === true) {
    return "supervisor_timeout";
  }
  if (exit?.nativeTimeout === true) {
    return "native_timeout";
  }
  return undefined;
}

/** Determines the typed `Execution.terminalReason` from exit and event facts. */
function _resolveTerminalReason(
  state: MeterState,
  tokens: Readonly<TokenAccountingSummary>,
): Execution["terminalReason"] {
  const exit = state.processExit;
  if (tokens.anyDrainFailed) {
    return "drain_timeout";
  }
  const direct = _resolveProcessExitTerminalReason(exit);
  if (direct !== undefined) {
    return direct;
  }
  if (tokens.anyTransportError) {
    return "transport_error";
  }
  if (state.sawGuardAbort) {
    return "guard_abort";
  }
  if (exit?.signal !== null && exit?.signal !== undefined) {
    return "signal";
  }
  if (
    exit?.exitCode !== null &&
    exit?.exitCode !== undefined &&
    exit.exitCode !== 0
  ) {
    return "nonzero_exit";
  }
  const normalStop =
    exit?.exitCode === 0 &&
    !state.sawAgentSettledAborted &&
    state.lastStopReason === "stop" &&
    state.sawTerminalAgentEvent;
  return normalStop ? "normal_stop" : "unknown";
}

/** Returns true iff tracked tool-call sets violate turn-scoped invariants. */
function _hasInconsistentToolCounts(state: Readonly<MeterState>): boolean {
  const sets = [
    state.startedCallKeys,
    state.endedCallKeys,
    state.blockedCallKeys,
    state.failedCallKeys,
    state.editCallKeys,
  ];
  const hasUnknownKey = sets.some((set) => {
    return [...set].some((key) => {
      return !state.requestedCallKeys.has(key);
    });
  });
  return (
    hasUnknownKey ||
    state.startedCallKeys.size + state.blockedCallKeys.size >
      state.requestedCallKeys.size ||
    state.failedCallKeys.size > state.requestedCallKeys.size ||
    state.editCallKeys.size > state.startedCallKeys.size
  );
}

/** Returns true iff any accounting invariant failed on `state`/`tokens`. */
function _hasAccountingGap(
  state: Readonly<MeterState>,
  tokens: Readonly<TokenAccountingSummary>,
  terminalReason: Execution["terminalReason"],
  timedOut: boolean,
): boolean {
  const missingAgentEvents =
    state.agentEndAssistantCount !== undefined &&
    state.agentEndAssistantCount > state.assistantTurns;
  const unfinishedCompaction =
    !timedOut && state.compactionStarts > state.compactionEnds;
  return (
    tokens.hasConflict ||
    tokens.missingUsage ||
    tokens.anyMalformedFrame ||
    state.initialError ||
    !state.sawPiEvents ||
    state.streamCorrupted ||
    state.droppedEvents ||
    state.toolAccountingInconsistent ||
    _hasInconsistentToolCounts(state) ||
    missingAgentEvents ||
    unfinishedCompaction ||
    terminalReason === "unknown"
  );
}

/** Collects failure reason codes and computes strict evidence completeness. */
function _evaluateCompleteness(
  state: MeterState,
  tokens: Readonly<TokenAccountingSummary>,
  terminalReason: Execution["terminalReason"],
): { reasons: ReasonCode[]; coverage: Execution["coverage"] } {
  const reasons = new Set<ReasonCode>();
  const exit = state.processExit;
  const timedOut =
    exit?.supervisorTimeout === true || exit?.nativeTimeout === true;
  if (exit?.stopConfirmed === false || exit === undefined) {
    reasons.add("stop_unconfirmed");
  }
  if (tokens.anyDrainFailed) {
    reasons.add("drain_failed");
    reasons.add("accounting_incomplete");
  }
  if (tokens.anyTransportError) {
    reasons.add("transport_failed");
    reasons.add("accounting_incomplete");
  }
  if (_hasAccountingGap(state, tokens, terminalReason, timedOut)) {
    reasons.add("accounting_incomplete");
  }
  const list = [...reasons];
  if (list.length === 0) {
    return { reasons: list, coverage: "complete" };
  }
  const hasAnySignal = state.requests.length > 0 || state.sawPiEvents;
  return { reasons: list, coverage: hasAnySignal ? "partial" : "missing" };
}

/** Resolves `Execution.counterSource` from observed relay and pi signals. */
function _resolveCounterSource(state: MeterState): Execution["counterSource"] {
  const hasRelay = state.requests.length > 0;
  const hasPi = state.piAssistantUsages.length > 0;
  if (hasRelay && hasPi) {
    return "relay_and_pi";
  }
  if (hasRelay) {
    return "relay_only";
  }
  if (hasPi) {
    return "pi_only";
  }
  return "none";
}

/** Wraps an observed integer count, or returns tagged unknown if unobserved/dropped. */
function _piCount(
  state: MeterState,
  value: number,
  tokens: Readonly<TokenAccountingSummary>,
): ObservedCount {
  if (!state.sawPiEvents) {
    return { status: "unknown", reason: "unobserved" };
  }
  if (
    state.streamCorrupted ||
    state.droppedEvents ||
    state.toolAccountingInconsistent ||
    _hasInconsistentToolCounts(state) ||
    (tokens.anyTransportError && !state.sawTerminalAgentEvent)
  ) {
    return { status: "unknown", reason: "stream_dropped" };
  }
  return { status: "observed", value };
}

/** Builds the validated `Execution` payload from finalized meter totals. */
function _buildExecutionRecord(options: {
  state: MeterState;
  tokens: Readonly<TokenAccountingSummary>;
  terminalReason: Execution["terminalReason"];
  coverage: Execution["coverage"];
}): Execution {
  const { state, tokens, terminalReason, coverage } = options;
  const exit = state.processExit;
  const interruptedCount = state.requests.filter((r) => {
    return r.interrupted;
  }).length;
  const drainedCount = state.requests.filter((r) => {
    return r.drained;
  }).length;
  return EXECUTION_SCHEMA.parse({
    exitCode: exit?.exitCode ?? null,
    signal: exit?.signal ?? null,
    supervisorTimeout: exit?.supervisorTimeout ?? false,
    nativeTimeout: exit?.nativeTimeout ?? false,
    terminalReason,
    turns: _piCount(state, state.assistantTurns, tokens),
    requestedCalls: _piCount(state, state.requestedCallKeys.size, tokens),
    callStarts: _piCount(state, state.startedCallKeys.size, tokens),
    callFailures: _piCount(state, state.failedCallKeys.size, tokens),
    errors: _piCount(state, state.errors, tokens),
    guardEvents: _piCount(state, state.guardCallKeys.size, tokens),
    editEvents: _piCount(state, state.editCallKeys.size, tokens),
    compactionEvents: _piCount(state, state.compactionEnds, tokens),
    requests: { status: "observed", value: state.requests.length },
    firstPromptTokens: tokens.firstPromptTokens,
    inputTokens: tokens.inputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
    outputTokens: tokens.outputTokens,
    interruptedRequests: { status: "observed", value: interruptedCount },
    drainedRequests: { status: "observed", value: drainedCount },
    deliveredBytes: { status: "observed", value: state.deliveredBytes },
    counterSource: _resolveCounterSource(state),
    coverage,
  });
}

/** Finalizes open requests, reconciles counters, and returns a validated `Execution`. */
function _finalizeExecution(state: MeterState): Execution {
  if (state.activeRequest !== undefined && !state.activeRequest.closed) {
    _feedRequestBytes(state.activeRequest, new Uint8Array(0), true);
    state.activeRequest.closed = true;
  }
  const tokens = _reconcileTokenAccounting(state);
  const terminalReason = _resolveTerminalReason(state, tokens);
  const { reasons, coverage } = _evaluateCompleteness(
    state,
    tokens,
    terminalReason,
  );
  state.lastFailureReasons = reasons;
  return _buildExecutionRecord({ state, tokens, terminalReason, coverage });
}

/** Creates an initial empty mutable `MeterState` for `arm`. */
function _createInitialState(
  arm: Arm,
  options: Readonly<MeasureInitialOptions>,
): MeterState {
  return {
    arm,
    options,
    initialInput: undefined,
    initialError: false,
    deliveryCut: false,
    requests: [],
    activeRequest: undefined,
    deliveredBytes: 0,
    sawPiEvents: false,
    streamCorrupted: false,
    droppedEvents: false,
    turnOrdinal: 0,
    turnStarts: 0,
    compactionStarts: 0,
    compactionEnds: 0,
    compactionInProgress: false,
    seenAssistantKeys: new Set<string>(),
    assistantTurns: 0,
    lastStopReason: undefined,
    sawGuardAbort: false,
    sawTerminalAgentEvent: false,
    sawAgentSettledAborted: false,
    agentEndAssistantCount: undefined,
    piAssistantUsages: [],
    requestedCallKeys: new Set<string>(),
    startedCallKeys: new Set<string>(),
    endedCallKeys: new Set<string>(),
    blockedCallKeys: new Set<string>(),
    failedCallKeys: new Set<string>(),
    guardCallKeys: new Set<string>(),
    editCallKeys: new Set<string>(),
    toolAccountingInconsistent: false,
    errors: 0,
    lastBeginBodyRef: undefined,
    lastObserveChunkRef: undefined,
    lastObserveDelivered: false,
    processExit: undefined,
    lastFailureReasons: [],
  };
}

/** Handles `onRequestStart`, deduplicating if `begin(body)` already started it. */
function _handleRelayStart(
  state: MeterState,
  event: Readonly<RelayRequestStartEvent>,
): void {
  if (
    state.lastBeginBodyRef !== undefined &&
    event.body === state.lastBeginBodyRef &&
    state.activeRequest !== undefined
  ) {
    state.lastBeginBodyRef = undefined;
    state.activeRequest.ordinal = event.requestOrdinal;
    return;
  }
  state.lastBeginBodyRef = undefined;
  _startTrackedRequest(state, event.body, event.requestOrdinal);
}

/** Handles `onRequestBytes`, deduplicating if `observe(chunk)` already fed it. */
function _handleRelayBytes(
  state: MeterState,
  event: Readonly<RelayRequestByteEvent>,
): void {
  const effectiveDelivered = event.delivered && !state.deliveryCut;
  if (
    state.lastObserveChunkRef !== undefined &&
    event.chunk === state.lastObserveChunkRef
  ) {
    state.lastObserveChunkRef = undefined;
    if (state.lastObserveDelivered && !effectiveDelivered) {
      state.deliveredBytes = Math.max(
        0,
        state.deliveredBytes - event.chunk.byteLength,
      );
    } else if (!state.lastObserveDelivered && effectiveDelivered) {
      state.deliveredBytes += event.chunk.byteLength;
    }
    return;
  }
  state.lastObserveChunkRef = undefined;
  const target = state.requests.find((req) => {
    return req.ordinal === event.requestOrdinal;
  });
  if (target === undefined) {
    return;
  }
  if (effectiveDelivered) {
    state.deliveredBytes += event.chunk.byteLength;
  }
  _feedRequestBytes(target, event.chunk, false);
}

/** Handles a typed relay request-end notification on the matching tracker. */
function _handleRelayEnd(
  state: MeterState,
  event: Readonly<RelayRequestEndEvent>,
): void {
  const target = state.requests.find((req) => {
    return req.ordinal === event.requestOrdinal;
  });
  if (target === undefined) {
    return;
  }
  _feedRequestBytes(target, new Uint8Array(0), true);
  target.statusCode = event.statusCode;
  target.interrupted = event.interrupted;
  target.drained = event.drained;
  target.drainFailed = event.drainFailed;
  target.error = event.error || event.statusCode >= 400;
  target.closed = true;
}

/** Feeds one raw chunk from `observe(chunk)` into the active tracked request. */
function _observeRawChunk(state: MeterState, chunk: Uint8Array): void {
  const active = state.activeRequest;
  if (active === undefined) {
    return;
  }
  state.lastObserveChunkRef = chunk;
  state.lastObserveDelivered = !state.deliveryCut;
  if (!state.deliveryCut) {
    state.deliveredBytes += chunk.byteLength;
  }
  _feedRequestBytes(active, chunk, false);
}

/** Builds the relay-facing callback methods for a `Meter` instance. */
function _createMeterRelayMethods(
  state: MeterState,
): Pick<
  Meter,
  | "begin"
  | "observe"
  | "onRequestStart"
  | "onRequestBytes"
  | "onRequestEnd"
  | "markDeliveryCut"
> {
  return {
    begin: (body) => {
      state.lastBeginBodyRef = body;
      _startTrackedRequest(state, body);
    },
    observe: (chunk) => {
      _observeRawChunk(state, chunk);
    },
    onRequestStart: (event) => {
      _handleRelayStart(state, event);
    },
    onRequestBytes: (event) => {
      _handleRelayBytes(state, event);
    },
    onRequestEnd: (event) => {
      _handleRelayEnd(state, event);
    },
    markDeliveryCut: () => {
      state.deliveryCut = true;
    },
  };
}

/** Builds the pi-event and finalization methods for a `Meter` instance. */
function _createMeterLifecycleMethods(
  state: MeterState,
): Pick<
  Meter,
  | "event"
  | "recordProcessExit"
  | "initial"
  | "finish"
  | "isComplete"
  | "getFailureReasons"
> {
  return {
    event: (line) => {
      _consumePiEventLine(state, line);
    },
    recordProcessExit: (info) => {
      state.processExit = { ...info };
    },
    initial: () => {
      if (state.initialInput === undefined) {
        throw new Error("No valid initial request has been measured yet.");
      }
      return structuredClone(state.initialInput);
    },
    finish: () => {
      return _finalizeExecution(state);
    },
    isComplete: () => {
      return _finalizeExecution(state).coverage === "complete";
    },
    getFailureReasons: () => {
      _finalizeExecution(state);
      return [...state.lastFailureReasons];
    },
  };
}

/**
 * Creates a per-slot authoritative usage and event accounting meter for `arm`.
 * Reconciles relay SSE final usage frames (including compaction and drained
 * tails) against pi JSONL events without retaining raw prompt/reply content.
 *
 * @param arm Target evaluation arm (`"bare-pi"` or `"magpie-legacy"`).
 * @param options Optional path substitution overrides for initial fingerprinting.
 * @returns Stateful `Meter` instance.
 */
export function createMeter(
  arm: Arm,
  options: Readonly<MeasureInitialOptions> = {},
): Meter {
  const state = _createInitialState(arm, options);
  return {
    ..._createMeterRelayMethods(state),
    ..._createMeterLifecycleMethods(state),
  };
}
