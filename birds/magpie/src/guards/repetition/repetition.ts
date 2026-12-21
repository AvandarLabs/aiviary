import { createHash } from "node:crypto";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { __test } from "../../../vendor/repetition-loop-abort.ts";

/** Number of recent tool calls inspected, including the incoming call. */
export const REPETITION_CALL_WINDOW = 12;

/** Identical call count in the window that triggers a repetition block. */
export const REPETITION_CALL_BLOCK_THRESHOLD = 3;

/** Repetition blocks since measured progress that terminate the run. */
export const REPETITION_STOP_AFTER_BLOCKS = 3;

/** Trailing normalized characters scanned for repeated assistant passages. */
export const REPETITION_TEXT_WINDOW = 6_000;

/** Normalized character advance between live stream repetition scans. */
export const REPETITION_TEXT_STRIDE = 300;

/** Minimum shortest period (characters) treated as a degenerate text loop. */
export const REPETITION_TEXT_MIN_PERIOD = 64;

/** Consecutive suffix copies required to flag an assistant passage loop. */
export const REPETITION_TEXT_REPEATS = 3;

/** Outcome of evaluating one tool call against the repetition window. */
export type RepetitionDecision = "allow" | "block" | "stop";

/** Options for checking an assistant message for repeating text passages. */
export type MatchMessageOptions = {
  message: unknown;
  final: boolean;
};

/** Per-run detector for repeated tool calls and assistant text loops. */
export type Repetition = {
  attempt: (event: Readonly<ToolCallEvent>) => RepetitionDecision;
  progress: () => void;
  startMessage: () => void;
  matches: (options: Readonly<MatchMessageOptions>) => boolean;
};

type TextScanOutcome = {
  matched: boolean;
  updatedCheckedLength: number;
};

const _TOOL_CALL_EVENT_SCHEMA = z.looseObject({
  toolName: z.string(),
  input: z.unknown(),
});

const _MATCH_MESSAGE_OPTIONS_SCHEMA = z.object({
  message: z.unknown(),
  final: z.boolean(),
});

const _MESSAGE_ROLE_SCHEMA = z.looseObject({
  role: z.string().optional(),
});

/** Serializes a plain object with sorted keys, omitting undefined entries. */
function _canonicalizeObject(
  record: Readonly<Record<string, unknown>>,
  activeAncestors: ReadonlySet<object>,
): string {
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys
    .filter((key) => {
      return record[key] !== undefined;
    })
    .map((key) => {
      const encodedValue = _canonicalizeValue(record[key], activeAncestors);
      return `${JSON.stringify(key)}:${encodedValue}`;
    });
  return `{${entries.join(",")}}`;
}

/** Serializes an object or array while guarding against reference cycles. */
function _canonicalizeContainer(
  container: object,
  activeAncestors: ReadonlySet<object>,
): string {
  if (activeAncestors.has(container)) {
    return '"[Circular]"';
  }
  const childAncestors = new Set(activeAncestors);
  childAncestors.add(container);
  if (Array.isArray(container)) {
    const items = container.map((element) => {
      return element === undefined
        ? "null"
        : _canonicalizeValue(element, childAncestors);
    });
    return `[${items.join(",")}]`;
  }
  return _canonicalizeObject(
    container as Record<string, unknown>,
    childAncestors,
  );
}

/** Serializes any validated tool input stably with sorted object keys. */
function _canonicalizeValue(
  value: unknown,
  activeAncestors: ReadonlySet<object>,
): string {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? JSON.stringify(value)
      : `{"$nonFinite":${JSON.stringify(String(value))}}`;
  }
  if (typeof value === "bigint") {
    return `{"$bigint":${JSON.stringify(value.toString())}}`;
  }
  if (typeof value === "object") {
    return _canonicalizeContainer(value, activeAncestors);
  }
  return JSON.stringify(String(value));
}

/** Builds a SHA-256 digest from validated tool name and canonical input. */
function _buildCallDigest(event: Readonly<ToolCallEvent>): string {
  const parsed = _TOOL_CALL_EVENT_SCHEMA.parse(event);
  const canonicalInput = _canonicalizeValue(parsed.input, new Set<object>());
  return createHash("sha256")
    .update(JSON.stringify(parsed.toolName))
    .update("\0")
    .update(canonicalInput)
    .digest("hex");
}

/** Returns true when a message explicitly declares a non-assistant role. */
function _isNonAssistantMessage(message: unknown): boolean {
  const parsed = _MESSAGE_ROLE_SCHEMA.safeParse(message);
  return (
    parsed.success &&
    parsed.data.role !== undefined &&
    parsed.data.role !== "assistant"
  );
}

/** Builds every 300-character stride boundary crossed since `checkedLength`. */
function _buildStrideCheckpoints(
  checkedLength: number,
  textLength: number,
): number[] {
  const firstCheckpoint = checkedLength + REPETITION_TEXT_STRIDE;
  if (textLength < firstCheckpoint) {
    return [];
  }
  const checkpointCount =
    Math.floor((textLength - firstCheckpoint) / REPETITION_TEXT_STRIDE) + 1;
  return Array.from({ length: checkpointCount }, (_unused, index) => {
    return firstCheckpoint + index * REPETITION_TEXT_STRIDE;
  });
}

/** Checks the trailing 6,000-char window ending at `endPosition` for loops. */
function _hasRepeatingSuffixAt(
  normalizedText: string,
  endPosition: number,
): boolean {
  const startPosition = Math.max(0, endPosition - REPETITION_TEXT_WINDOW);
  const windowTail = normalizedText.slice(startPosition, endPosition);
  if (
    windowTail.length <
    REPETITION_TEXT_MIN_PERIOD * REPETITION_TEXT_REPEATS
  ) {
    return false;
  }
  const repeatingUnit = __test.repeatingSuffix(
    windowTail,
    REPETITION_TEXT_REPEATS,
  );
  return (
    repeatingUnit !== null && repeatingUnit.length >= REPETITION_TEXT_MIN_PERIOD
  );
}

/** Scans crossed strides and optional final suffix without mutating inputs. */
function _scanAssistantText(
  checkedLength: number,
  options: Readonly<MatchMessageOptions>,
): TextScanOutcome {
  const parsed = _MATCH_MESSAGE_OPTIONS_SCHEMA.parse(options);
  if (_isNonAssistantMessage(parsed.message)) {
    return { matched: false, updatedCheckedLength: checkedLength };
  }
  const normalizedText = __test.normalise(__test.streamedText(parsed.message));
  const checkpoints = _buildStrideCheckpoints(
    checkedLength,
    normalizedText.length,
  );
  const matchedCheckpoint = checkpoints.find((checkpoint) => {
    return _hasRepeatingSuffixAt(normalizedText, checkpoint);
  });
  if (matchedCheckpoint !== undefined) {
    return { matched: true, updatedCheckedLength: matchedCheckpoint };
  }
  const lastStride = checkpoints[checkpoints.length - 1];
  const updatedCheckedLength = lastStride ?? checkedLength;
  const shouldCheckEnd =
    (parsed.final || lastStride !== undefined) &&
    lastStride !== normalizedText.length;
  const matchedEnd = shouldCheckEnd
    ? _hasRepeatingSuffixAt(normalizedText, normalizedText.length)
    : false;
  return { matched: matchedEnd, updatedCheckedLength };
}

/**
 * Creates a per-run repetition detector tracking identical tool-call attempts
 * across a 12-call window, progress-gated stop streaks, and streamed assistant
 * text or thinking loops.
 */
export function createRepetition(): Repetition {
  let recentDigests: string[] = [];
  let blocksSinceProgress = 0;
  let checkedLength = 0;

  return {
    attempt: (event: Readonly<ToolCallEvent>): RepetitionDecision => {
      const digest = _buildCallDigest(event);
      recentDigests = [...recentDigests, digest].slice(-REPETITION_CALL_WINDOW);
      const occurrenceCount = recentDigests.filter((entry) => {
        return entry === digest;
      }).length;
      if (occurrenceCount < REPETITION_CALL_BLOCK_THRESHOLD) {
        return "allow";
      }
      blocksSinceProgress += 1;
      return blocksSinceProgress >= REPETITION_STOP_AFTER_BLOCKS
        ? "stop"
        : "block";
    },
    progress: (): void => {
      recentDigests = [];
      blocksSinceProgress = 0;
    },
    startMessage: (): void => {
      checkedLength = 0;
    },
    matches: (options: Readonly<MatchMessageOptions>): boolean => {
      const outcome = _scanAssistantText(checkedLength, options);
      checkedLength = outcome.updatedCheckedLength;
      return outcome.matched;
    },
  };
}
