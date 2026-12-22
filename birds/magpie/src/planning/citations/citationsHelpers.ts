import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { assertCapturedScopeIntact } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import { assertBirdHomeIntactIfPresent } from "../sharedHelpers/birdHomeHelpers.ts";
import { isPlainRecord } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  PendingReadCall,
  TrackerLimits,
  TrackerMutableState,
  VerifyFindingsOptions,
  VisibleRead,
  VisibleReadTracker,
  VisibleReadTrackerOptions,
} from "./citations.types.ts";
import { loadFreshCitedFiles } from "./citationsFileHelpers.ts";
import {
  extractStrictTextResult,
  extractVisibleLines,
  parsePendingReadCall,
  parseReadTruncationDetails,
} from "./citationsParseHelpers.ts";
import {
  assertAllFindingsVerified,
  filterValidUniqueReads,
  parseCandidateFindings,
} from "./citationsVerifyHelpers.ts";

export type {
  VerifyFindingsOptions,
  VisibleRead,
  VisibleReadTracker,
  VisibleReadTrackerOptions,
} from "./citations.types.ts";

/** Maximum number of `VisibleRead` entries retained per planning prompt. */
export const MAX_RETAINED_READS = 256;

/** Max cumulative UTF-8 bytes retained across reads in one prompt (4 MiB). */
export const MAX_RETAINED_READ_BYTES = 4 * 1024 * 1024;

/** Maximum UTF-8 bytes accepted from one stock `read` tool result (64 KiB). */
export const MAX_SINGLE_READ_BYTES = 64 * 1024;

/** Maximum visible lines accepted from one stock `read` tool result. */
export const MAX_SINGLE_READ_LINES = 2_000;

/** Maximum unique tool call IDs tracked per planning prompt. */
export const MAX_TRACKED_TOOL_CALLS = 1_024;

/** Estimates UTF-8 byte cost retained in memory for one `VisibleRead`. */
function _computeVisibleReadBytes(
  options: Readonly<{ path: string; lines: readonly string[] }>,
): number {
  const linesBytes = options.lines.reduce((total, line) => {
    return total + Buffer.byteLength(line, "utf8") + 1;
  }, 0);
  return Buffer.byteLength(options.path, "utf8") + linesBytes;
}

/** Validates and defaults retention limits for `createVisibleReadTracker`. */
function _buildTrackerLimits(
  options: Readonly<VisibleReadTrackerOptions>,
): TrackerLimits {
  const limits: TrackerLimits = {
    maxEntries: options.maxEntries ?? MAX_RETAINED_READS,
    maxTotalBytes: options.maxTotalBytes ?? MAX_RETAINED_READ_BYTES,
    maxSingleReadBytes: options.maxSingleReadBytes ?? MAX_SINGLE_READ_BYTES,
    maxSingleReadLines: options.maxSingleReadLines ?? MAX_SINGLE_READ_LINES,
    maxTrackedCallIds: options.maxTrackedCallIds ?? MAX_TRACKED_TOOL_CALLS,
  };
  const valid = Object.values(limits).every((value) => {
    return Number.isSafeInteger(value) && value >= 1;
  });
  if (!valid) {
    throw new Error("Visible read tracker bounds must be positive integers.");
  }
  return limits;
}

/** Poisons a duplicate/ambiguous `toolCallId` and drops any retained read. */
function _poisonCallId(state: TrackerMutableState, toolCallId: string): void {
  if (
    state.seenCallIds.has(toolCallId) ||
    state.seenCallIds.size < state.limits.maxTrackedCallIds
  ) {
    state.seenCallIds.add(toolCallId);
    state.poisonedCallIds.add(toolCallId);
  }
  state.pendingStarts.delete(toolCallId);
  const removedBytes = state.entryBytesByCallId.get(toolCallId);
  if (removedBytes !== undefined) {
    state.entryBytesByCallId.delete(toolCallId);
    state.retainedBytes = Math.max(0, state.retainedBytes - removedBytes);
    state.reads = state.reads.filter((entry) => {
      return entry.toolCallId !== toolCallId;
    });
  }
}

/** Handles one `tool_execution_start` event on `state`. */
function _onToolExecutionStart(
  state: TrackerMutableState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (
    event["type"] !== "tool_execution_start" ||
    event["parentToolCallId"] !== undefined ||
    typeof event["toolCallId"] !== "string" ||
    event["toolCallId"].trim() === ""
  ) {
    return;
  }
  const toolCallId = event["toolCallId"];
  if (
    state.seenCallIds.has(toolCallId) ||
    state.poisonedCallIds.has(toolCallId)
  ) {
    _poisonCallId(state, toolCallId);
    return;
  }
  if (state.seenCallIds.size >= state.limits.maxTrackedCallIds) {
    return;
  }
  state.seenCallIds.add(toolCallId);
  if (event["toolName"] !== "read") {
    return;
  }
  const pending = parsePendingReadCall({
    toolCallId,
    args: event["args"],
  });
  if (pending !== undefined) {
    state.pendingStarts.set(toolCallId, pending);
  }
}

/** Retains one validated `VisibleRead` if it fits within retention caps. */
function _retainVisibleReadIfBounded(
  state: TrackerMutableState,
  entry: Readonly<VisibleRead>,
): void {
  const entryBytes = _computeVisibleReadBytes({
    path: entry.path,
    lines: entry.lines,
  });
  if (
    entryBytes > state.limits.maxSingleReadBytes ||
    state.reads.length >= state.limits.maxEntries ||
    state.retainedBytes + entryBytes > state.limits.maxTotalBytes
  ) {
    return;
  }
  state.reads.push({
    toolCallId: entry.toolCallId,
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    lines: [...entry.lines],
  });
  state.entryBytesByCallId.set(entry.toolCallId, entryBytes);
  state.retainedBytes += entryBytes;
}

/** Consumes a unique pending read start for `toolCallId`, poisoning dupes. */
function _consumePendingReadStart(
  state: TrackerMutableState,
  toolCallId: string,
): PendingReadCall | undefined {
  if (
    state.completedCallIds.has(toolCallId) ||
    state.poisonedCallIds.has(toolCallId)
  ) {
    _poisonCallId(state, toolCallId);
    return undefined;
  }
  const pending = state.pendingStarts.get(toolCallId);
  if (pending === undefined) {
    _poisonCallId(state, toolCallId);
    return undefined;
  }
  state.pendingStarts.delete(toolCallId);
  state.completedCallIds.add(toolCallId);
  return pending;
}

/** Extracts a `VisibleRead` from a successful `read` tool end payload. */
function _extractVisibleReadFromResult(
  options: Readonly<{
    state: TrackerMutableState;
    pending: Readonly<PendingReadCall>;
    result: unknown;
  }>,
): VisibleRead | undefined {
  const { state, pending, result } = options;
  if (!isPlainRecord(result) || result["isError"] === true) {
    return undefined;
  }
  const rawText = extractStrictTextResult({
    content: result["content"],
    maxSingleReadBytes: state.limits.maxSingleReadBytes,
  });
  if (rawText === undefined) {
    return undefined;
  }
  const lines = extractVisibleLines({
    rawText,
    startLine: pending.startLine,
    limit: pending.limit,
    truncation: parseReadTruncationDetails(result["details"]),
    maxSingleReadLines: state.limits.maxSingleReadLines,
  });
  if (lines === undefined) {
    return undefined;
  }
  return {
    toolCallId: pending.toolCallId,
    path: pending.path,
    startLine: pending.startLine,
    endLine: pending.startLine + lines.length - 1,
    lines,
  };
}

/** Handles one `tool_execution_end` event on `state`. */
function _onToolExecutionEnd(
  state: TrackerMutableState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (
    event["type"] !== "tool_execution_end" ||
    event["parentToolCallId"] !== undefined ||
    typeof event["toolCallId"] !== "string" ||
    event["toolCallId"].trim() === ""
  ) {
    return;
  }
  const pending = _consumePendingReadStart(state, event["toolCallId"]);
  if (
    pending === undefined ||
    event["toolName"] !== "read" ||
    event["isError"] !== false
  ) {
    return;
  }
  const visible = _extractVisibleReadFromResult({
    state,
    pending,
    result: event["result"],
  });
  if (visible !== undefined) {
    _retainVisibleReadIfBounded(state, visible);
  }
}

/**
 * Creates a bounded correlator that pairs unique successful stock `read`
 * `tool_execution_start` and `tool_execution_end` events by call ID, exact
 * path, and offset while excluding images, errors, truncation notices, and
 * paging footers.
 */
export function createVisibleReadTracker(
  options: Readonly<VisibleReadTrackerOptions> = {},
): VisibleReadTracker {
  const state: TrackerMutableState = {
    limits: _buildTrackerLimits(options),
    seenCallIds: new Set(),
    completedCallIds: new Set(),
    poisonedCallIds: new Set(),
    pendingStarts: new Map(),
    entryBytesByCallId: new Map(),
    reads: [],
    retainedBytes: 0,
  };
  return {
    recordToolExecutionStart: (event) => {
      _onToolExecutionStart(state, event);
    },
    recordToolExecutionEnd: (event) => {
      _onToolExecutionEnd(state, event);
    },
    getReads: () => {
      return state.reads.map((entry) => {
        return { ...entry, lines: [...entry.lines] };
      });
    },
    getRetainedBytes: () => {
      return state.retainedBytes;
    },
  };
}

/**
 * Validates every exploration finding against both the correlated visible
 * `reads` returned by stock `read` and a fresh safe file read under `scope`.
 *
 * Rejects invented, unread, out-of-range, changed, truncated-away, or
 * ineligible citations, and throws with an actionable `--magpie-plan` remedy
 * when any citation fails or no grounded finding survives.
 */
export async function verifyFindings(
  options: Readonly<VerifyFindingsOptions>,
): Promise<void> {
  const { scope, findings, reads, gitEnv } = options;
  if (scope.git.status === "error") {
    throw new Error(scope.git.reason);
  }
  const validatedFindings = parseCandidateFindings(findings);
  const sourceMode = scope.git.status === "repo" ? "git" : "plain";
  await assertWorkspaceCwdIntact(scope);
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await assertBirdHomeIntactIfPresent(scope);
  const enumeration = await enumerateDetailed({ workspace: scope, gitEnv });
  const presentEligiblePaths = new Set<string>(
    enumeration.paths.filter((relativePath) => {
      return !enumeration.absentPaths.has(relativePath);
    }),
  );
  const uniquePaths = Array.from(
    new Set(
      validatedFindings.map((finding) => {
        return finding.path;
      }),
    ),
  );
  const freshByPath = await loadFreshCitedFiles({
    scope,
    paths: uniquePaths,
    presentEligiblePaths,
    nestedRepoChecker: createNestedRepoChecker(gitEnv),
  });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await assertBirdHomeIntactIfPresent(scope);
  assertAllFindingsVerified({
    findings: validatedFindings,
    validReads: filterValidUniqueReads(reads),
    freshByPath,
  });
}
