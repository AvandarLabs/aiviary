import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MAX_CHECKPOINT_BYTES } from "../guards/checkpoint/checkpoint.types.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { assertSafeParentChain } from "../guards/checkpoint/fileCaptureHelpers.ts";
import { assertCapturedScopeIntact } from "../guards/checkpoint/treeIdentity/createTreeIdentity.ts";
import { getSafeRealDirectoryFromPath } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../guards/safety/safety.types.ts";
import {
  FINDING_SCHEMA,
  isSafePlanningRelativePath,
  isWellFormedUtf16,
  type Finding,
} from "./records.ts";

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

const _ALLOWED_READ_ARG_KEYS = new Set(["path", "offset", "limit"]);
const _READ_CHUNK_BYTES = 65_536;
const _NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";
const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const _FIRST_LINE_EXCEEDS_PATTERN =
  /^\[Line ([1-9]\d*) is [^,\]]+, exceeds [^\]]+ limit\. Use bash: sed -n '([1-9]\d*)p' .+ \| head -c \d+\]$/;
const _TRUNCATED_FOOTER_PATTERN =
  /\n\n\[Showing lines ([1-9]\d*)-([1-9]\d*) of ([1-9]\d*)(?: \([^)\n]+ limit\))?\. Use offset=([1-9]\d*) to continue\.\]$/;
const _PAGING_FOOTER_PATTERN =
  /\n\n\[([1-9]\d*) more lines in file\. Use offset=([1-9]\d*) to continue\.\]$/;

/** One correlated successful stock `read` observation of visible text lines. */
export type VisibleRead = {
  toolCallId: string;
  path: string;
  startLine: number;
  endLine: number;
  lines: string[];
};

/** Optional retention bounds for a `VisibleReadTracker`. */
export type VisibleReadTrackerOptions = {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxSingleReadBytes?: number;
  maxSingleReadLines?: number;
  maxTrackedCallIds?: number;
};

/** Stateful correlator for stock `read` tool execution start/end events. */
export type VisibleReadTracker = {
  recordToolExecutionStart: (event: Readonly<Record<string, unknown>>) => void;
  recordToolExecutionEnd: (event: Readonly<Record<string, unknown>>) => void;
  getReads: () => VisibleRead[];
  getRetainedBytes: () => number;
};

/** Inputs for verifying exploration findings against reads and live files. */
export type VerifyFindingsOptions = {
  scope: WorkspaceScope;
  findings: readonly Finding[];
  reads: readonly VisibleRead[];
  gitEnv?: Record<string, string>;
};

type PendingReadCall = {
  toolCallId: string;
  path: string;
  startLine: number;
  limit: number | undefined;
};

type ResolvedTrackerLimits = {
  maxEntries: number;
  maxTotalBytes: number;
  maxSingleReadBytes: number;
  maxSingleReadLines: number;
  maxTrackedCallIds: number;
};

type TrackerMutableState = {
  readonly limits: ResolvedTrackerLimits;
  readonly seenCallIds: Set<string>;
  readonly completedCallIds: Set<string>;
  readonly poisonedCallIds: Set<string>;
  readonly pendingStarts: Map<string, PendingReadCall>;
  readonly entryBytesByCallId: Map<string, number>;
  reads: VisibleRead[];
  retainedBytes: number;
};

type ReadTruncationDetails =
  | { kind: "none" }
  | { kind: "exclude" }
  | { kind: "truncated"; outputLines: number; content: string | undefined };

type ExtractVisibleLinesOptions = {
  rawText: string;
  startLine: number;
  limit: number | undefined;
  truncation: ReadTruncationDetails;
  maxSingleReadLines: number;
};

type StripTruncationFooterOptions = {
  rawText: string;
  startLine: number;
  expectedLines: number | undefined;
  expectedContent: string | undefined;
};

type ReadHandleChunksOptions = {
  fileHandle: FileHandle;
  expectedSize: bigint;
  chunks: Buffer[];
  totalRead: number;
};

type VerifyReadOpenFileOptions = {
  scope: WorkspaceScope;
  segments: readonly string[];
  leafPath: string;
  beforeStats: BigIntStats;
  fileHandle: FileHandle;
};

type FreshFileResult =
  | { ok: true; lines: string[] }
  | { ok: false; reason: string };

type ReadFreshSafeFileOptions = {
  scope: WorkspaceScope;
  relativePath: string;
  presentEligiblePaths: ReadonlySet<string>;
  nestedRepoChecker: NestedRepoChecker;
};

type LoadFreshCitedFilesOptions = {
  scope: WorkspaceScope;
  paths: readonly string[];
  presentEligiblePaths: ReadonlySet<string>;
  nestedRepoChecker: NestedRepoChecker;
};

/** Checks whether an unknown value is a non-null plain record. */
function _isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks whether an optional read paging argument is a positive safe int. */
function _isOptionalPositiveInt(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

/** Strips at most one trailing `\r` from an `\n`-split text line. */
function _stripTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Normalizes `\n`-split lines, optionally dropping one EOF empty element. */
function _normalizeLines(
  options: Readonly<{ rawText: string; dropTrailingEof: boolean }>,
): string[] {
  const split = options.rawText.split("\n");
  if (options.dropTrailingEof && options.rawText.endsWith("\n")) {
    split.pop();
  }
  return split.map(_stripTrailingCarriageReturn);
}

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
function _resolveTrackerLimits(
  options: Readonly<VisibleReadTrackerOptions>,
): ResolvedTrackerLimits {
  const limits: ResolvedTrackerLimits = {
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

/** Parses and validates `tool_execution_start.args` for a stock `read` call. */
function _parsePendingReadCall(
  options: Readonly<{ toolCallId: string; args: unknown }>,
): PendingReadCall | undefined {
  if (!_isPlainRecord(options.args)) {
    return undefined;
  }
  const hasUnsupportedKey = Object.keys(options.args).some((key) => {
    return !_ALLOWED_READ_ARG_KEYS.has(key);
  });
  if (hasUnsupportedKey) {
    return undefined;
  }
  const rawPath = options.args["path"];
  const rawOffset = options.args["offset"];
  const rawLimit = options.args["limit"];
  if (
    typeof rawPath !== "string" ||
    !isSafePlanningRelativePath(rawPath) ||
    !_isOptionalPositiveInt(rawOffset) ||
    !_isOptionalPositiveInt(rawLimit)
  ) {
    return undefined;
  }
  return {
    toolCallId: options.toolCallId,
    path: rawPath,
    startLine: rawOffset ?? 1,
    limit: rawLimit,
  };
}

/** Inspects `result.details` to reject images/redirects and read truncation. */
function _parseReadTruncationDetails(details: unknown): ReadTruncationDetails {
  if (details === undefined) {
    return { kind: "none" };
  }
  if (
    !_isPlainRecord(details) ||
    details["readDirRedirect"] !== undefined ||
    details["imageUnsupportedByModel"] !== undefined
  ) {
    return { kind: "exclude" };
  }
  const truncation = details["truncation"];
  if (truncation === undefined) {
    return { kind: "none" };
  }
  if (
    !_isPlainRecord(truncation) ||
    truncation["firstLineExceedsLimit"] === true
  ) {
    return { kind: "exclude" };
  }
  if (truncation["truncated"] !== true) {
    return truncation["truncated"] === false
      ? { kind: "none" }
      : { kind: "exclude" };
  }
  const outputLines = truncation["outputLines"];
  const content = truncation["content"];
  if (
    typeof outputLines !== "number" ||
    !Number.isSafeInteger(outputLines) ||
    outputLines <= 0 ||
    (content !== undefined && typeof content !== "string")
  ) {
    return { kind: "exclude" };
  }
  return { kind: "truncated", outputLines, content };
}

/** Extracts text from `result.content`, rejecting images or non-text blocks. */
function _extractStrictTextResult(
  options: Readonly<{ content: unknown; maxSingleReadBytes: number }>,
): string | undefined {
  if (!Array.isArray(options.content) || options.content.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  const allText = options.content.every((block) => {
    if (
      !_isPlainRecord(block) ||
      block["type"] !== "text" ||
      typeof block["text"] !== "string"
    ) {
      return false;
    }
    texts.push(block["text"]);
    return true;
  });
  if (!allText) {
    return undefined;
  }
  const joined = texts.join("");
  if (
    !isWellFormedUtf16(joined) ||
    Buffer.byteLength(joined, "utf8") > options.maxSingleReadBytes
  ) {
    return undefined;
  }
  return joined;
}

/** Strips a stock `[Showing lines ...]` truncation footer when valid. */
function _stripTruncationFooter(
  options: Readonly<StripTruncationFooterOptions>,
): string[] | undefined {
  const match = _TRUNCATED_FOOTER_PATTERN.exec(options.rawText);
  if (match === null) {
    return undefined;
  }
  const footerStart = Number(match[1]);
  const footerEnd = Number(match[2]);
  const footerTotal = Number(match[3]);
  const footerNext = Number(match[4]);
  const count = footerEnd - footerStart + 1;
  if (
    footerStart !== options.startLine ||
    footerEnd < footerStart ||
    footerNext !== footerEnd + 1 ||
    footerEnd >= footerTotal ||
    (options.expectedLines !== undefined && count !== options.expectedLines)
  ) {
    return undefined;
  }
  const body = options.rawText.slice(0, match.index);
  if (
    options.expectedContent !== undefined &&
    body !== options.expectedContent
  ) {
    return undefined;
  }
  const lines = _normalizeLines({ rawText: body, dropTrailingEof: false });
  return lines.length === count ? lines : undefined;
}

/** Strips a user-limited `[N more lines in file...]` footer when valid. */
function _stripPagingFooter(
  options: Readonly<{ rawText: string; startLine: number; limit: number }>,
): string[] | undefined {
  const match = _PAGING_FOOTER_PATTERN.exec(options.rawText);
  if (match === null) {
    return undefined;
  }
  const footerNext = Number(match[2]);
  if (footerNext !== options.startLine + options.limit) {
    return undefined;
  }
  const body = options.rawText.slice(0, match.index);
  const lines = _normalizeLines({ rawText: body, dropTrailingEof: false });
  return lines.length === options.limit ? lines : undefined;
}

/** Extracts visible lines when `details.truncation` was not truncated. */
function _extractUntruncatedVisibleLines(
  options: Readonly<{
    rawText: string;
    startLine: number;
    limit: number | undefined;
  }>,
): string[] | undefined {
  const { rawText, startLine, limit } = options;
  const firstExceeds = _FIRST_LINE_EXCEEDS_PATTERN.exec(rawText);
  if (
    firstExceeds !== null &&
    firstExceeds[1] === firstExceeds[2] &&
    Number(firstExceeds[1]) === startLine
  ) {
    return undefined;
  }
  const stripped =
    _stripTruncationFooter({
      rawText,
      startLine,
      expectedLines: undefined,
      expectedContent: undefined,
    }) ??
    (limit !== undefined
      ? _stripPagingFooter({ rawText, startLine, limit })
      : undefined);
  if (stripped !== undefined) {
    return stripped;
  }
  return rawText === ""
    ? undefined
    : _normalizeLines({ rawText, dropTrailingEof: true });
}

/** Extracts exact visible file lines, excluding notices and paging footers. */
function _extractVisibleLines(
  options: Readonly<ExtractVisibleLinesOptions>,
): string[] | undefined {
  const { rawText, startLine, limit, truncation, maxSingleReadLines } = options;
  if (truncation.kind === "exclude") {
    return undefined;
  }
  const lines =
    truncation.kind === "truncated"
      ? _stripTruncationFooter({
          rawText,
          startLine,
          expectedLines: truncation.outputLines,
          expectedContent: truncation.content,
        })
      : _extractUntruncatedVisibleLines({ rawText, startLine, limit });
  if (
    lines === undefined ||
    lines.length === 0 ||
    lines.length > maxSingleReadLines ||
    (limit !== undefined && lines.length > limit) ||
    !Number.isSafeInteger(startLine + lines.length - 1)
  ) {
    return undefined;
  }
  return lines;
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
  const pending = _parsePendingReadCall({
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
  if (!_isPlainRecord(result) || result["isError"] === true) {
    return undefined;
  }
  const rawText = _extractStrictTextResult({
    content: result["content"],
    maxSingleReadBytes: state.limits.maxSingleReadBytes,
  });
  if (rawText === undefined) {
    return undefined;
  }
  const lines = _extractVisibleLines({
    rawText,
    startLine: pending.startLine,
    limit: pending.limit,
    truncation: _parseReadTruncationDetails(result["details"]),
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
    limits: _resolveTrackerLimits(options),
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

/** Verifies `scope.birdHomeIdentity` has not drifted when present. */
async function _assertBirdHomeIntactIfPresent(
  scope: Readonly<WorkspaceScope>,
): Promise<void> {
  if (scope.birdHomeIdentity === undefined) {
    return;
  }
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: scope.birdHome,
    label: "birdHome",
  });
  if (canonicalHome !== scope.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const stats = await lstat(canonicalHome, { bigint: true });
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: scope.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
}

/** Verifies two regular-file stat snapshots describe the same file. */
function _areRegularStatsMatching(
  beforeStats: BigIntStats,
  afterStats: BigIntStats,
): boolean {
  return (
    !afterStats.isSymbolicLink() &&
    afterStats.isFile() &&
    afterStats.nlink === 1n &&
    afterStats.dev === beforeStats.dev &&
    afterStats.ino === beforeStats.ino &&
    afterStats.size === beforeStats.size &&
    afterStats.mode === beforeStats.mode &&
    afterStats.mtimeNs === beforeStats.mtimeNs &&
    afterStats.ctimeNs === beforeStats.ctimeNs
  );
}

/** Reads an open regular file handle in bounded chunks up to `expectedSize`. */
async function _readHandleBoundedChunks(
  options: Readonly<ReadHandleChunksOptions>,
): Promise<Buffer> {
  const chunkBuffer = Buffer.allocUnsafe(_READ_CHUNK_BYTES);
  const { bytesRead } = await options.fileHandle.read(
    chunkBuffer,
    0,
    _READ_CHUNK_BYTES,
    null,
  );
  if (bytesRead === 0) {
    if (BigInt(options.totalRead) !== options.expectedSize) {
      throw new Error("File shrank concurrently during citation verification.");
    }
    return Buffer.concat(options.chunks, options.totalRead);
  }
  const nextTotal = options.totalRead + bytesRead;
  if (
    nextTotal > MAX_CHECKPOINT_BYTES ||
    BigInt(nextTotal) > options.expectedSize
  ) {
    throw new Error("File exceeded size limit during citation verification.");
  }
  options.chunks.push(chunkBuffer.subarray(0, bytesRead));
  return _readHandleBoundedChunks({ ...options, totalRead: nextTotal });
}

/** Reads and post-verifies an already opened `O_NOFOLLOW` file handle. */
async function _readAndVerifyOpenFile(
  options: Readonly<VerifyReadOpenFileOptions>,
): Promise<Buffer> {
  const { scope, segments, leafPath, beforeStats, fileHandle } = options;
  const openedStats = await fileHandle.stat({ bigint: true });
  if (!_areRegularStatsMatching(beforeStats, openedStats)) {
    throw new Error("Target file identity changed on open.");
  }
  const bytes = await _readHandleBoundedChunks({
    fileHandle,
    expectedSize: openedStats.size,
    chunks: [],
    totalRead: 0,
  });
  await assertSafeParentChain({
    workspace: scope,
    segments,
    lstatFunction: lstat,
  });
  const [afterHandleStats, afterPathStats] = await Promise.all([
    fileHandle.stat({ bigint: true }),
    lstat(leafPath, { bigint: true }),
  ]);
  if (
    !_areRegularStatsMatching(openedStats, afterHandleStats) ||
    !_areRegularStatsMatching(openedStats, afterPathStats)
  ) {
    throw new Error("Target file changed concurrently during citation read.");
  }
  return bytes;
}

/** Walks parent dirs safely, rejecting links, protected dirs, nested repos. */
async function _assertSafeParentDirectories(
  options: Readonly<{
    scope: WorkspaceScope;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const step = async (index: number, currentPath: string): Promise<void> => {
    const segment = options.parentSegments[index];
    if (segment === undefined) {
      return;
    }
    const nextPath = join(currentPath, segment);
    const stats = await lstat(nextPath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("Cited file parent is not a real directory.");
    }
    const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
    if (
      isProtectedWorkspacePathOrIdentity({
        workspace: options.scope,
        absolutePath: nextPath,
        identity,
      }) ||
      (await options.nestedRepoChecker.isNestedRepo(nextPath)) ||
      (await realpath(nextPath)) !== nextPath
    ) {
      throw new Error("Cited file parent resides in an ineligible location.");
    }
    return step(index + 1, nextPath);
  };
  await step(0, options.scope.cwd);
}

/** Inspects a cited leaf path before opening with `O_NOFOLLOW`. */
async function _inspectSafeCitedLeaf(
  options: Readonly<{ scope: WorkspaceScope; leafPath: string }>,
): Promise<BigIntStats | undefined> {
  const { scope, leafPath } = options;
  const beforeStats = await lstat(leafPath, { bigint: true });
  const identity: FileIdentity = { dev: beforeStats.dev, ino: beforeStats.ino };
  const isEligibleLeaf =
    !beforeStats.isSymbolicLink() &&
    beforeStats.isFile() &&
    beforeStats.nlink === 1n &&
    beforeStats.size <= BigInt(MAX_CHECKPOINT_BYTES) &&
    !isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: leafPath,
      identity,
    }) &&
    (await realpath(leafPath)) === leafPath;
  return isEligibleLeaf ? beforeStats : undefined;
}

type OpenAndDecodeCitedLeafOptions = {
  scope: WorkspaceScope;
  segments: readonly string[];
  leafPath: string;
  beforeStats: BigIntStats;
};

/** Opens and decodes a verified leaf file into normalized UTF-8 lines. */
async function _openAndDecodeCitedLeaf(
  options: Readonly<OpenAndDecodeCitedLeafOptions>,
): Promise<string[]> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  const fileHandle = await open(options.leafPath, openFlags);
  try {
    const rawBytes = await _readAndVerifyOpenFile({
      ...options,
      fileHandle,
    });
    const decoded = _STRICT_UTF8_DECODER.decode(rawBytes);
    return _normalizeLines({ rawText: decoded, dropTrailingEof: true });
  } finally {
    await fileHandle.close();
  }
}

/** Safely reads one live eligible file into normalized UTF-8 lines. */
async function _readFreshSafeFileLines(
  options: Readonly<ReadFreshSafeFileOptions>,
): Promise<FreshFileResult> {
  const { scope, relativePath, presentEligiblePaths, nestedRepoChecker } =
    options;
  if (
    !isSafePlanningRelativePath(relativePath) ||
    !presentEligiblePaths.has(relativePath)
  ) {
    return {
      ok: false,
      reason: `Citation ${relativePath} is not an eligible present workspace file.`,
    };
  }
  try {
    const segments = validateRelativePathSegments(relativePath);
    await _assertSafeParentDirectories({
      scope,
      parentSegments: segments.slice(0, -1),
      nestedRepoChecker,
    });
    const leafPath = join(scope.cwd, ...segments);
    const beforeStats = await _inspectSafeCitedLeaf({ scope, leafPath });
    if (beforeStats === undefined) {
      return {
        ok: false,
        reason: `Citation ${relativePath} is not an eligible single-link regular file.`,
      };
    }
    const lines = await _openAndDecodeCitedLeaf({
      scope,
      segments,
      leafPath,
      beforeStats,
    });
    return { ok: true, lines };
  } catch {
    return {
      ok: false,
      reason: `Citation ${relativePath} could not be safely read as UTF-8 text.`,
    };
  }
}

/** Validates caller `VisibleRead` records and rejects duplicate IDs. */
function _filterValidUniqueReads(reads: readonly VisibleRead[]): VisibleRead[] {
  const counts = new Map<string, number>();
  reads.forEach((entry) => {
    if (
      typeof entry.toolCallId === "string" &&
      entry.toolCallId.trim() !== ""
    ) {
      counts.set(entry.toolCallId, (counts.get(entry.toolCallId) ?? 0) + 1);
    }
  });
  return reads.filter((entry) => {
    const validRange =
      typeof entry.toolCallId === "string" &&
      counts.get(entry.toolCallId) === 1 &&
      isSafePlanningRelativePath(entry.path) &&
      Number.isSafeInteger(entry.startLine) &&
      entry.startLine >= 1 &&
      Number.isSafeInteger(entry.endLine) &&
      Array.isArray(entry.lines) &&
      entry.lines.length > 0 &&
      entry.endLine === entry.startLine + entry.lines.length - 1;
    if (!validRange) {
      return false;
    }
    return entry.lines.every((line) => {
      return (
        typeof line === "string" &&
        isWellFormedUtf16(line) &&
        !line.includes("\n")
      );
    });
  });
}

/** Finds the latest valid `VisibleRead` covering `(path, line)`. */
function _findLatestCoveringRead(
  options: Readonly<{
    reads: readonly VisibleRead[];
    path: string;
    line: number;
  }>,
): VisibleRead | undefined {
  let matched: VisibleRead | undefined;
  options.reads.forEach((entry) => {
    if (
      entry.path === options.path &&
      options.line >= entry.startLine &&
      options.line <= entry.endLine
    ) {
      matched = entry;
    }
  });
  return matched;
}

/** Verifies one validated `Finding` against `reads` and fresh live lines. */
function _verifyOneFinding(
  options: Readonly<{
    finding: Readonly<Finding>;
    validReads: readonly VisibleRead[];
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): string | undefined {
  const { finding, validReads, freshByPath } = options;
  const fresh = freshByPath.get(finding.path);
  if (fresh === undefined || !fresh.ok) {
    return (
      fresh?.reason ??
      `Citation ${finding.path}:${finding.line} could not be read.`
    );
  }
  const coveringRead = _findLatestCoveringRead({
    reads: validReads,
    path: finding.path,
    line: finding.line,
  });
  if (coveringRead === undefined) {
    return `Citation ${finding.path}:${finding.line} was not visible in any stock read.`;
  }
  const visibleLine = coveringRead.lines[finding.line - coveringRead.startLine];
  const freshLine = fresh.lines[finding.line - 1];
  if (visibleLine === undefined || freshLine === undefined) {
    return `Citation ${finding.path}:${finding.line} is beyond end of file.`;
  }
  if (visibleLine !== freshLine) {
    return `Citation ${finding.path}:${finding.line} changed since it was read.`;
  }
  if (!freshLine.includes(finding.excerpt)) {
    return `Citation ${finding.path}:${finding.line} excerpt was not found on that line.`;
  }
  return undefined;
}

/** Loads fresh safe file lines sequentially for every unique cited path. */
async function _loadFreshCitedFiles(
  options: Readonly<LoadFreshCitedFilesOptions>,
): Promise<Map<string, FreshFileResult>> {
  const results = new Map<string, FreshFileResult>();
  await options.paths.reduce<Promise<void>>(async (chain, relativePath) => {
    await chain;
    const outcome = await _readFreshSafeFileLines({
      scope: options.scope,
      relativePath,
      presentEligiblePaths: options.presentEligiblePaths,
      nestedRepoChecker: options.nestedRepoChecker,
    });
    results.set(relativePath, outcome);
  }, Promise.resolve());
  return results;
}

/** Validates findings schema and requires at least one candidate finding. */
function _parseCandidateFindings(findings: readonly Finding[]): Finding[] {
  if (findings.length === 0) {
    throw new Error(
      `No grounded planning findings survived citation verification. ${_NEW_RUN_REMEDY}`,
    );
  }
  return findings.map((finding) => {
    const parsed = FINDING_SCHEMA.safeParse(finding);
    if (!parsed.success) {
      throw new Error(`Invalid planning citation shape. ${_NEW_RUN_REMEDY}`);
    }
    return parsed.data;
  });
}

/** Throws an actionable error if any finding failed or none survived. */
function _assertAllFindingsVerified(
  options: Readonly<{
    findings: readonly Finding[];
    validReads: readonly VisibleRead[];
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): void {
  const failures: string[] = [];
  let survivedCount = 0;
  options.findings.forEach((finding) => {
    const failure = _verifyOneFinding({
      finding,
      validReads: options.validReads,
      freshByPath: options.freshByPath,
    });
    if (failure === undefined) {
      survivedCount += 1;
    } else {
      failures.push(failure);
    }
  });
  if (failures.length === 0) {
    return;
  }
  if (survivedCount === 0) {
    throw new Error(
      `No grounded planning findings survived citation verification (${failures[0]}). ${_NEW_RUN_REMEDY}`,
    );
  }
  throw new Error(
    `Planning citation verification failed (${failures[0]}). ${_NEW_RUN_REMEDY}`,
  );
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
  const validatedFindings = _parseCandidateFindings(findings);
  const sourceMode = scope.git.status === "repo" ? "git" : "plain";
  await assertWorkspaceCwdIntact(scope);
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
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
  const freshByPath = await _loadFreshCitedFiles({
    scope,
    paths: uniquePaths,
    presentEligiblePaths,
    nestedRepoChecker: createNestedRepoChecker(gitEnv),
  });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
  _assertAllFindingsVerified({
    findings: validatedFindings,
    validReads: _filterValidUniqueReads(reads),
    freshByPath,
  });
}
