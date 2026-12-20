import { parseStrictUniqueJson } from "../relay/relay.ts";
import { isRecord } from "../shared/fsNoFollow.ts";
import { measureInitial } from "./initialMeasure.ts";
import { asNonNegInt } from "./meterTypes.ts";
import type {
  MeterState,
  RequestTracker,
  UpstreamUsageRecord,
} from "./meterTypes.ts";

/** Extracts final upstream usage integers from one parsed SSE/JSON object. */
function _extractUpstreamUsage(
  payload: unknown,
): UpstreamUsageRecord | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const usage = payload["usage"];
  if (!isRecord(usage)) {
    return undefined;
  }
  const promptTokens = asNonNegInt(usage["prompt_tokens"]);
  const completionTokens = asNonNegInt(usage["completion_tokens"]);
  if (promptTokens === undefined || completionTokens === undefined) {
    return undefined;
  }
  const rawDetails = usage["prompt_tokens_details"];
  const detailsRecord = isRecord(rawDetails) ? rawDetails : {};
  const cachedTokens = asNonNegInt(
    detailsRecord["cached_tokens"] ??
      detailsRecord["prompt_cache_hit_tokens"] ??
      usage["cached_tokens"] ??
      usage["prompt_cache_hit_tokens"],
  );
  const cacheWriteTokens = asNonNegInt(
    detailsRecord["cache_write_tokens"] ??
      detailsRecord["cache_creation_input_tokens"] ??
      usage["cache_write_tokens"] ??
      usage["cache_creation_input_tokens"],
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
  if (!isRecord(value)) {
    return false;
  }
  const record = value;
  const nonEmptyStringKeys = [
    "content",
    "reasoning",
    "reasoning_content",
    "thinking",
    "refusal",
  ] as const;
  if (
    nonEmptyStringKeys.some((key) => {
      const entry = record[key];
      return typeof entry === "string" && entry.length > 0;
    })
  ) {
    return true;
  }
  if (Array.isArray(record["content"]) && record["content"].length > 0) {
    return true;
  }
  if (Array.isArray(record["tool_calls"]) && record["tool_calls"].length > 0) {
    return true;
  }
  return (
    record["function_call"] !== undefined && record["function_call"] !== null
  );
}

/** Returns true iff an SSE/JSON completion chunk has generated content. */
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
    if (!isRecord(choice)) {
      return false;
    }
    return (
      _chunkObjectHasGeneratedContent(choice["delta"]) ||
      _chunkObjectHasGeneratedContent(choice["message"]) ||
      (typeof choice["text"] === "string" && choice["text"].length > 0)
    );
  });
}

/** Updates usage/error state for one parsed SSE/JSON object payload. */
function _applyParsedSseRecord(
  tracker: RequestTracker,
  record: Readonly<Record<string, unknown>>,
  sseEvent: string | undefined,
): void {
  if (_isInBandErrorPayload(record, sseEvent)) {
    tracker.sawStreamError = true;
    tracker.finalUsage = undefined;
    return;
  }
  if (tracker.sawMalformedFrame || tracker.sawStreamError) {
    return;
  }
  const usage = _extractUpstreamUsage(record);
  if (usage !== undefined) {
    tracker.finalUsage = usage;
    return;
  }
  if (tracker.finalUsage !== undefined && _payloadHasGeneratedContent(record)) {
    tracker.finalUsage = undefined;
  }
}

/** Parses one SSE/JSON payload and invalidates errors or interim usage. */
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
    if (!isRecord(parsed)) {
      tracker.sawMalformedFrame = true;
      tracker.finalUsage = undefined;
      return;
    }
    _applyParsedSseRecord(tracker, parsed, sseEvent);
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

/** Feeds streamed bytes through the request's UTF-8 decoder and splitter. */
export function feedRequestBytes(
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

/** Detects whether a request body is a compaction request. */
function _isCompactionBody(
  body: Uint8Array,
  compactionInProgress: boolean,
): boolean {
  if (compactionInProgress) {
    return true;
  }
  try {
    const parsed = parseStrictUniqueJson(body);
    if (isRecord(parsed)) {
      const tools = parsed["tools"];
      return !Array.isArray(tools) || tools.length === 0;
    }
  } catch {
    return false;
  }
  return false;
}

/** Starts tracking a new upstream request ordinal and measures request 1. */
export function startTrackedRequest(
  state: MeterState,
  body: Uint8Array,
  ordinalOverride?: number,
): void {
  if (state.activeRequest !== undefined && !state.activeRequest.closed) {
    feedRequestBytes(state.activeRequest, new Uint8Array(0), true);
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
