import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  MAX_DECLARED_CHECKS,
  buildDeclarationDigest,
  parseChecks,
  type Check,
  type Selection,
} from "./declarations.ts";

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

const _MAX_END_REASON_BYTES = 1_024;
const _RUN_ID_PATTERN = /^[0-9a-f]{16,64}$/;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const _SIGNED_DECIMAL_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;
const _UNSIGNED_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const _ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const _UNPAIRED_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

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

/** Returns `true` when `text` contains no unpaired UTF-16 surrogates. */
function _isWellFormedUtf16(text: string): boolean {
  return !_UNPAIRED_SURROGATE_PATTERN.test(text);
}

/** Returns `true` for raw control, line-sep, zero-width, or bidi chars. */
function _hasUnescapedControlOrBidi(text: string): boolean {
  return [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLineSep = code === 0x2028 || code === 0x2029;
    const isZeroWidth =
      code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff;
    const isBidi =
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c;
    return isControl || isLineSep || isZeroWidth || isBidi;
  });
}

/** Validates escaped text fields bounded by `maxBytes` UTF-8 bytes. */
function _isValidEscapedText(
  options: Readonly<{
    text: string;
    maxBytes: number;
    requireNonBlank: boolean;
  }>,
): boolean {
  const { text, maxBytes, requireNonBlank } = options;
  if (requireNonBlank && text.trim() === "") {
    return false;
  }
  return (
    _isWellFormedUtf16(text) &&
    !_hasUnescapedControlOrBidi(text) &&
    Buffer.byteLength(text, "utf8") <= maxBytes
  );
}

/**
 * Returns `true` when `value` is a canonical 64-hex lowercase SHA-256 digest.
 *
 * Used to distinguish verified tree digests from `"unknown"` markers.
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

const _NONNEGATIVE_SAFE_INT = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .refine((value) => {
    return !Object.is(value, -0);
  });

const _TREE_DIGEST_OR_UNKNOWN_SCHEMA = z.union([
  z.literal("unknown"),
  z.string().regex(_SHA256_HEX_PATTERN),
]);

const _SERIALIZED_FILE_IDENTITY_SCHEMA: z.ZodType<SerializedFileIdentity> =
  z.strictObject({
    dev: z.string().regex(_SIGNED_DECIMAL_PATTERN),
    ino: z.string().regex(_UNSIGNED_DECIMAL_PATTERN),
  });

const _SPILL_STATUS_SCHEMA: z.ZodType<CheckSpillStatus> = z.discriminatedUnion(
  "status",
  [
    z.strictObject({ status: z.literal("none") }),
    z.strictObject({
      status: z.literal("retained"),
      path: z.string().regex(SPILL_RELATIVE_PATH_PATTERN),
      identity: _SERIALIZED_FILE_IDENTITY_SCHEMA,
      byteLength: _NONNEGATIVE_SAFE_INT,
      sha256: z.string().regex(_SHA256_HEX_PATTERN),
    }),
    z.strictObject({ status: z.literal("lost") }),
  ],
);

const _FAILURE_KIND_SCHEMA: z.ZodType<CheckFailureKind> = z.enum([
  "denied",
  "aborted",
  "timeout",
  "invalid-status",
  "execution-error",
  "scan-error",
  "storage-error",
]);

/** Validates a Run record's declared checks and digest via `parseChecks`. */
function _refineRunRecordChecks(
  record: Readonly<{ checks: readonly Check[]; declarationDigest: string }>,
  ctx: z.RefinementCtx,
): void {
  const parsed = parseChecks(JSON.stringify(record.checks));
  if (parsed.kind !== "declared") {
    ctx.addIssue({
      code: "custom",
      message: "Run record checks failed declaration validation.",
    });
    return;
  }
  const recomputedDigest = buildDeclarationDigest(record.checks);
  if (
    parsed.declarationDigest !== record.declarationDigest ||
    recomputedDigest !== record.declarationDigest
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Run record declarationDigest does not match checks.",
    });
  }
}

const _RUN_RECORD_SCHEMA = z
  .strictObject({
    version: z.literal(LEDGER_RECORD_VERSION),
    type: z.literal("run"),
    runId: z.string().regex(_RUN_ID_PATTERN),
    cwd: z
      .string()
      .min(1)
      .refine((cwd) => {
        return (
          isAbsolute(cwd) && _isWellFormedUtf16(cwd) && !cwd.includes("\0")
        );
      }),
    cwdIdentity: _SERIALIZED_FILE_IDENTITY_SCHEMA,
    sourceMode: z.enum(["git", "plain"]),
    omissions: z.record(z.string().min(1), _NONNEGATIVE_SAFE_INT),
    manifest: z.literal(MANIFEST_RELATIVE_PATH),
    manifestIdentity: _SERIALIZED_FILE_IDENTITY_SCHEMA,
    manifestSha256: z.string().regex(_SHA256_HEX_PATTERN),
    checks: z
      .array(z.strictObject({ id: z.string(), command: z.string() }))
      .min(1)
      .max(MAX_DECLARED_CHECKS),
    declarationDigest: z.string().regex(_SHA256_HEX_PATTERN),
    startedAt: z.string().refine(isValidIsoTimestamp),
  })
  .superRefine(_refineRunRecordChecks);

/** Strict Zod schema for version-1 `run` ledger rows. */
export const RUN_RECORD_SCHEMA: z.ZodType<RunRecord> = _RUN_RECORD_SCHEMA;

/** Validates phase/attempt bounds and exitCode/failureKind mutual exclusion. */
function _refineResultRecord(
  record: Readonly<ResultRecord>,
  ctx: z.RefinementCtx,
): void {
  if (record.phase === "baseline" && record.attempt !== 0) {
    ctx.addIssue({
      code: "custom",
      message: "Baseline result attempt must be 0.",
    });
  }
  if (record.phase === "completion" && record.attempt < 1) {
    ctx.addIssue({
      code: "custom",
      message: "Completion result attempt must be at least 1.",
    });
  }
  const hasExitCode = record.exitCode !== undefined;
  const hasFailureKind = record.failureKind !== undefined;
  if (hasExitCode === hasFailureKind) {
    ctx.addIssue({
      code: "custom",
      message:
        "Result record must carry either exitCode or failureKind, never both or neither.",
    });
  }
}

const _RESULT_RECORD_SCHEMA = z
  .strictObject({
    version: z.literal(LEDGER_RECORD_VERSION),
    type: z.literal("result"),
    phase: z.enum(["baseline", "completion"]),
    attempt: _NONNEGATIVE_SAFE_INT,
    id: z.string().regex(_CHECK_ID_PATTERN),
    recordedAt: z.string().refine(isValidIsoTimestamp),
    durationMs: _NONNEGATIVE_SAFE_INT,
    beforeDigest: _TREE_DIGEST_OR_UNKNOWN_SCHEMA,
    afterDigest: _TREE_DIGEST_OR_UNKNOWN_SCHEMA,
    exitCode: _NONNEGATIVE_SAFE_INT.optional(),
    failureKind: _FAILURE_KIND_SCHEMA.optional(),
    tail: z.string().refine((tail) => {
      return _isValidEscapedText({
        text: tail,
        maxBytes: MAX_CHECK_TAIL_BYTES,
        requireNonBlank: false,
      });
    }),
    truncated: z.boolean(),
    spill: _SPILL_STATUS_SCHEMA,
  })
  .superRefine(_refineResultRecord);

/** Strict Zod schema for version-1 `result` ledger rows. */
export const RESULT_RECORD_SCHEMA: z.ZodType<ResultRecord> =
  _RESULT_RECORD_SCHEMA;

/** Validates verdict consistency with `finalAttempt`, `repairs`, and digest. */
function _refineEndRecord(
  record: Readonly<EndRecord>,
  ctx: z.RefinementCtx,
): void {
  if (record.repairs > record.finalAttempt) {
    ctx.addIssue({
      code: "custom",
      message: "Repairs cannot exceed recorded completion attempts.",
    });
  }
  if (record.verdict === "verified" || record.verdict === "failed") {
    if (record.finalAttempt < 1) {
      ctx.addIssue({
        code: "custom",
        message: "Verified or failed verdict requires at least one completion.",
      });
    }
    if (!isKnownTreeDigest(record.finalDigest)) {
      ctx.addIssue({
        code: "custom",
        message: "Verified or failed verdict requires a known finalDigest.",
      });
    }
    if (record.repairs > record.finalAttempt - 1) {
      ctx.addIssue({
        code: "custom",
        message: "Repairs cannot exceed completed retry transitions.",
      });
    }
  }
}

const _END_RECORD_SCHEMA = z
  .strictObject({
    version: z.literal(LEDGER_RECORD_VERSION),
    type: z.literal("end"),
    verdict: z.enum(["verified", "failed", "unverified"]),
    reason: z.string().refine((reason) => {
      return _isValidEscapedText({
        text: reason,
        maxBytes: _MAX_END_REASON_BYTES,
        requireNonBlank: true,
      });
    }),
    finalAttempt: _NONNEGATIVE_SAFE_INT,
    repairs: _NONNEGATIVE_SAFE_INT.max(MAX_REPAIR_COUNT),
    finalDigest: _TREE_DIGEST_OR_UNKNOWN_SCHEMA,
    endedAt: z.string().refine(isValidIsoTimestamp),
  })
  .superRefine(_refineEndRecord);

/** Strict Zod schema for version-1 `end` ledger rows. */
export const END_RECORD_SCHEMA: z.ZodType<EndRecord> = _END_RECORD_SCHEMA;

/** Strict discriminated union schema for any version-1 ledger record. */
export const LEDGER_RECORD_SCHEMA: z.ZodType<LedgerRecord> =
  z.discriminatedUnion("type", [
    _RUN_RECORD_SCHEMA,
    _RESULT_RECORD_SCHEMA,
    _END_RECORD_SCHEMA,
  ]);

/**
 * Validates `record` with `LEDGER_RECORD_SCHEMA` and encodes one bounded
 * newline-terminated UTF-8 JSONL line.
 *
 * Called by `ledger.ts` before every append so malformed or oversized records
 * never reach disk.
 */
export function encodeLedgerRecordLine(record: Readonly<LedgerRecord>): Buffer {
  const validated = LEDGER_RECORD_SCHEMA.parse(record);
  const serialized = JSON.stringify(validated);
  if (serialized.includes("\n") || serialized.includes("\r")) {
    throw new Error("Encoded ledger record contains an unescaped line break.");
  }
  const lineBuffer = Buffer.from(`${serialized}\n`, "utf8");
  if (lineBuffer.byteLength > MAX_LEDGER_LINE_BYTES) {
    throw new Error(
      "Encoded ledger record exceeds the 128 KiB JSONL line limit.",
    );
  }
  return lineBuffer;
}

/** Decodes and Zod-validates one non-empty line within the 128 KiB cap. */
function _parseOneLedgerLine(line: string): LedgerRecord {
  if (line.length === 0 || line.includes("\r")) {
    throw new Error("Ledger contains an empty or CR-terminated line.");
  }
  if (Buffer.byteLength(line, "utf8") + 1 > MAX_LEDGER_LINE_BYTES) {
    throw new Error("Ledger line exceeds the 128 KiB JSONL line limit.");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(line);
  } catch (error: unknown) {
    throw new Error("Ledger contains malformed JSON.", { cause: error });
  }
  return LEDGER_RECORD_SCHEMA.parse(parsedJson);
}

/**
 * Strictly decodes UTF-8 JSONL bytes from a ledger into validated records.
 *
 * Rejects empty buffers, missing trailing newlines, invalid UTF-8 bytes,
 * blank or CR lines, lines over 128 KiB, and any schema violation.
 */
export function decodeLedgerLines(
  rawBytes: Readonly<Uint8Array>,
): LedgerRecord[] {
  if (rawBytes.byteLength === 0) {
    throw new Error("Ledger file is empty.");
  }
  if (rawBytes[rawBytes.byteLength - 1] !== 0x0a) {
    throw new Error("Ledger file is torn or missing a trailing newline.");
  }
  let decodedText: string;
  try {
    decodedText = _STRICT_UTF8_DECODER.decode(rawBytes);
  } catch (error: unknown) {
    throw new Error("Ledger file contains invalid UTF-8 bytes.", {
      cause: error,
    });
  }
  return decodedText
    .slice(0, -1)
    .split("\n")
    .map((line) => {
      return _parseOneLedgerLine(line);
    });
}
