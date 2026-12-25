import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  MAX_DECLARED_CHECKS,
  createSelectionFromChecks,
  makeDeclarationDigestFromChecks,
  type Check,
} from "../declarations/declarationsHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  MAX_CHECK_TAIL_BYTES,
  MAX_REPAIR_COUNT,
  SPILL_RELATIVE_PATH_PATTERN,
  isKnownTreeDigest,
  isValidIsoTimestamp,
  type CheckFailureKind,
  type CheckSpillStatus,
  type EndRecord,
  type LedgerRecord,
  type ResultRecord,
  type RunRecord,
  type SerializedFileIdentity,
} from "./recordPrimitivesHelpers.ts";

const _MAX_END_REASON_BYTES = 1_024;
const _RUN_ID_PATTERN = /^[0-9a-f]{16,64}$/;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const _SIGNED_DECIMAL_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;
const _UNSIGNED_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const _UNPAIRED_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

/** Strict Zod schema for the reason a check produced no exit code. */
export const CHECK_FAILURE_KIND_SCHEMA: z.ZodType<CheckFailureKind> = z.enum([
  "denied",
  "aborted",
  "timeout",
  "invalid-status",
  "execution-error",
  "scan-error",
  "storage-error",
]);

/** Validates a Run record's declared checks and their digest. */
function _refineRunRecordChecks(
  options: Readonly<{
    record: Readonly<{ checks: readonly Check[]; declarationDigest: string }>;
    maxChecks: number;
    ctx: z.RefinementCtx;
  }>,
): void {
  const { record, maxChecks, ctx } = options;
  const parsed = createSelectionFromChecks({
    checks: record.checks,
    maxChecks,
  });
  if (parsed.kind !== "declared") {
    ctx.addIssue({
      code: "custom",
      message: "Run record checks failed declaration validation.",
    });
    return;
  }
  const recomputedDigest = makeDeclarationDigestFromChecks(record.checks);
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

const _RUN_RECORD_FIELDS_SCHEMA = z.strictObject({
  version: z.literal(LEDGER_RECORD_VERSION),
  type: z.literal("run"),
  runId: z.string().regex(_RUN_ID_PATTERN),
  cwd: z
    .string()
    .min(1)
    .refine((cwd) => {
      return isAbsolute(cwd) && _isWellFormedUtf16(cwd) && !cwd.includes("\0");
    }),
  cwdIdentity: _SERIALIZED_FILE_IDENTITY_SCHEMA,
  sourceMode: z.enum(["git", "plain"]),
  omissions: z.record(z.string().min(1), _NONNEGATIVE_SAFE_INT),
  manifest: z.literal(MANIFEST_RELATIVE_PATH),
  manifestIdentity: _SERIALIZED_FILE_IDENTITY_SCHEMA,
  manifestSha256: z.string().regex(_SHA256_HEX_PATTERN),
  checks: z.array(z.strictObject({ id: z.string(), command: z.string() })),
  declarationDigest: z.string().regex(_SHA256_HEX_PATTERN),
  startedAt: z.string().refine(isValidIsoTimestamp),
});

/** Adds the check rules, with their limit, to the Run record's fields. */
function _createRefinedRunSchema(
  maxChecks: number,
): typeof _RUN_RECORD_FIELDS_SCHEMA {
  return _RUN_RECORD_FIELDS_SCHEMA.superRefine((record, ctx) => {
    _refineRunRecordChecks({ record, maxChecks, ctx });
  });
}

/**
 * Creates the strict Zod schema for version-1 `run` ledger rows with 1 to
 * `maxChecks` checks. The default is the limit that M6 history was written with.
 */
export function createRunRecordSchema(
  maxChecks = MAX_DECLARED_CHECKS,
): z.ZodType<RunRecord> {
  return _createRefinedRunSchema(maxChecks);
}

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
    failureKind: CHECK_FAILURE_KIND_SCHEMA.optional(),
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

/**
 * Creates the strict discriminated union schema for any version-1 ledger
 * record, with the same `maxChecks` rule as `createRunRecordSchema`.
 */
export function createLedgerRecordSchema(
  maxChecks = MAX_DECLARED_CHECKS,
): z.ZodType<LedgerRecord> {
  return z.discriminatedUnion("type", [
    _createRefinedRunSchema(maxChecks),
    _RESULT_RECORD_SCHEMA,
    _END_RECORD_SCHEMA,
  ]);
}
