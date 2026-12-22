import type { Check, Selection } from "../declarations/declarationsHelpers.ts";

/** Current schema version written to and validated from `ledger.jsonl`. */
export const LEDGER_RECORD_VERSION = 1 as const;

/** Maximum encoded UTF-8 line length (128 KiB, including trailing newline). */
export const MAX_LEDGER_LINE_BYTES = 131_072;

/** Maximum UTF-8 byte length permitted for an escaped check output tail. */
export const MAX_CHECK_TAIL_BYTES = 4_096;

/** Maximum repair continuations allowed in one Magpie run. */
export const MAX_REPAIR_COUNT = 2;

/** Private ledger filename created inside the captured run directory. */
export const LEDGER_FILENAME = "ledger.jsonl";

/** Relative checkpoint manifest filename referenced in Run records. */
export const MANIFEST_RELATIVE_PATH = "manifest.json";

/** Relative pathname pattern for retained private check output spills. */
export const SPILL_RELATIVE_PATH_PATTERN =
  /^spills\/bash-[0-9a-f]{16,64}\.log$/;

const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const _ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Narrowed declared selection produced by `parseChecks`. */
export type DeclaredSelection = Extract<Selection, { kind: "declared" }>;

/** Execution phase for a recorded check result. */
export type CheckPhase = "baseline" | "completion";

/** Distinct non-ordinary failure categories for a check execution. */
export type CheckFailureKind =
  | "denied"
  | "aborted"
  | "timeout"
  | "invalid-status"
  | "execution-error"
  | "scan-error"
  | "storage-error";

/** Decimal string encoding of a POSIX `(dev, ino)` file identity. */
export type SerializedFileIdentity = {
  dev: string;
  ino: string;
};

/** Integrity metadata persisted for one retained private check output spill. */
export type RetainedSpillRef = {
  path: string;
  identity: SerializedFileIdentity;
  byteLength: number;
  sha256: string;
};

/** Spill retention state recorded alongside one check result. */
export type CheckSpillStatus =
  | { status: "none" }
  | ({ status: "retained" } & RetainedSpillRef)
  | { status: "lost" };

/** Final verdict recorded in the terminal End row of a run ledger. */
export type EvidenceVerdict = "verified" | "failed" | "unverified";

/** Lowercase 64-hex SHA-256 tree digest or explicit `"unknown"` marker. */
export type TreeDigestOrUnknown = string;

/** Opening run metadata row persisted first in `ledger.jsonl`. */
export type RunRecord = {
  version: 1;
  type: "run";
  runId: string;
  cwd: string;
  cwdIdentity: SerializedFileIdentity;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  manifest: "manifest.json";
  manifestIdentity: SerializedFileIdentity;
  manifestSha256: string;
  checks: Check[];
  declarationDigest: string;
  startedAt: string;
};

/** One check result passed to `ledger.append` and feedback builders. */
export type CheckResult = {
  phase: CheckPhase;
  attempt: number;
  id: string;
  recordedAt: string;
  durationMs: number;
  beforeDigest: TreeDigestOrUnknown;
  afterDigest: TreeDigestOrUnknown;
  exitCode?: number;
  failureKind?: CheckFailureKind;
  tail: string;
  truncated: boolean;
  spill: CheckSpillStatus;
};

/** Versioned check result row persisted in `ledger.jsonl`. */
export type ResultRecord = CheckResult & {
  version: 1;
  type: "result";
};

/** Terminal verdict payload passed to `ledger.finish`. */
export type End = {
  verdict: EvidenceVerdict;
  reason: string;
  finalAttempt: number;
  repairs: number;
  finalDigest: TreeDigestOrUnknown;
  endedAt: string;
};

/** Terminal verdict row persisted last in `ledger.jsonl`. */
export type EndRecord = End & {
  version: 1;
  type: "end";
};

/** Discriminated union of all version-1 records stored in `ledger.jsonl`. */
export type LedgerRecord = RunRecord | ResultRecord | EndRecord;

/**
 * Returns `true` when `value` is a canonical 64-hex lowercase SHA-256 digest.
 *
 * Distinguishes verified tree digests from `"unknown"` markers.
 */
export function isKnownTreeDigest(value: string): boolean {
  return _SHA256_HEX_PATTERN.test(value);
}

/**
 * Validates a strict timezone-qualified ISO-8601 timestamp string.
 *
 * Used by record schemas for run start, result, and end timestamps.
 */
export function isValidIsoTimestamp(value: string): boolean {
  const match = _ISO_TIMESTAMP_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) {
    return false;
  }
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }
  return Number.isFinite(Date.parse(value));
}
