import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Finding } from "../records/records.types.ts";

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

/** Internal validated start arguments tracked for one stock `read` call. */
export type PendingReadCall = {
  toolCallId: string;
  path: string;
  startLine: number;
  limit: number | undefined;
};

/** Internal validated retention bounds for `VisibleReadTracker`. */
export type TrackerLimits = {
  maxEntries: number;
  maxTotalBytes: number;
  maxSingleReadBytes: number;
  maxSingleReadLines: number;
  maxTrackedCallIds: number;
};

/** Internal mutable correlation state owned by `VisibleReadTracker`. */
export type TrackerMutableState = {
  readonly limits: TrackerLimits;
  readonly seenCallIds: Set<string>;
  readonly completedCallIds: Set<string>;
  readonly poisonedCallIds: Set<string>;
  readonly pendingStarts: Map<string, PendingReadCall>;
  readonly entryBytesByCallId: Map<string, number>;
  reads: VisibleRead[];
  retainedBytes: number;
};

/** Internal parsed `result.details` truncation state for a `read` tool call. */
export type ReadTruncationDetails =
  | { kind: "none" }
  | { kind: "exclude" }
  | { kind: "truncated"; outputLines: number; content: string | undefined };

/** Internal result of safely reading one fresh workspace file for citations. */
export type FreshFileResult =
  | { ok: true; lineMatches: Map<number, boolean> }
  | { ok: false; reason: string };

/** Findings covered by visible reads and the only live lines worth reading. */
export type PreparedFindings = {
  findings: Finding[];
  failures: string[];
  linesByPath: Map<string, Map<number, string>>;
};
