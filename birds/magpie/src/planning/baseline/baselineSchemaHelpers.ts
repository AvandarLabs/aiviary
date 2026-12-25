import { z } from "zod";
import {
  MAX_DECLARED_CHECKS,
  createSelectionFromChecks,
  makeDeclarationDigestFromChecks,
  type Selection,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  isValidIsoTimestamp,
  type DeclaredSelection,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  DECIMAL_FILE_IDENTITY_SCHEMA,
  createFileIdentityFromDecimalIdentity,
} from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  Baseline,
  BaselineArtifacts,
  BaselinePin,
  BaselineRow,
  ParsedExpectedPin,
  PinnedBaselineFile,
} from "./baseline.types.ts";

const _RUN_ID_PATTERN = /^[0-9a-f]{16,64}$/;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const _NONNEGATIVE_SAFE_INT = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .refine((value) => {
    return !Object.is(value, -0);
  });

/** Strict Zod schema for one pinned private evidence-ledger artifact file. */
export const PINNED_BASELINE_FILE_SCHEMA: z.ZodType<PinnedBaselineFile> =
  z.strictObject({
    identity: DECIMAL_FILE_IDENTITY_SCHEMA,
    sha256: z.string().regex(_SHA256_HEX_PATTERN),
  });

/** Strict Zod schema for one historical attempt-zero check result row. */
export const BASELINE_ROW_SCHEMA: z.ZodType<BaselineRow> = z.strictObject({
  id: z.string().regex(_CHECK_ID_PATTERN),
  exitCode: _NONNEGATIVE_SAFE_INT,
  recordedAt: z.string().refine(isValidIsoTimestamp),
});

/** Strict Zod schema for pinned private evidence-ledger baseline artifacts. */
export const BASELINE_ARTIFACTS_SCHEMA: z.ZodType<BaselineArtifacts> =
  z.strictObject({
    guardsDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
    runDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
    manifest: PINNED_BASELINE_FILE_SCHEMA,
    ledger: PINNED_BASELINE_FILE_SCHEMA,
  });

/** Strict Zod schema for validated historical evidence-ledger baseline data. */
export const BASELINE_SCHEMA: z.ZodType<Baseline> = z.strictObject({
  sourceId: z.string().regex(_RUN_ID_PATTERN),
  treeDigest: z.string().regex(_SHA256_HEX_PATTERN),
  startedAt: z.string().refine(isValidIsoTimestamp),
  endedAt: z.string().refine(isValidIsoTimestamp),
  artifacts: BASELINE_ARTIFACTS_SCHEMA,
  rows: z.array(BASELINE_ROW_SCHEMA).min(1).max(MAX_DECLARED_CHECKS),
});

const _BASELINE_PIN_SCHEMA = z.strictObject({
  sourceId: z.string().regex(_RUN_ID_PATTERN),
  treeDigest: z.string().regex(_SHA256_HEX_PATTERN).optional(),
  startedAt: z.string().refine(isValidIsoTimestamp).optional(),
  endedAt: z.string().refine(isValidIsoTimestamp).optional(),
  artifacts: z.strictObject({
    guardsDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA.optional(),
    runDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA.optional(),
    manifest: PINNED_BASELINE_FILE_SCHEMA,
    ledger: PINNED_BASELINE_FILE_SCHEMA,
  }),
  rows: z.array(BASELINE_ROW_SCHEMA).min(1).optional(),
});

/** Validates that `selection` is declared and matches its own digest. */
export function assertDeclaredSelection(
  options: Readonly<{ selection: Selection; maxChecks?: number }>,
): DeclaredSelection {
  const { selection, maxChecks } = options;
  if (selection.kind !== "declared") {
    throw new Error("Historical baseline requires declared --magpie-checks.");
  }
  const reparsed = createSelectionFromChecks({
    checks: selection.checks,
    maxChecks,
  });
  if (
    reparsed.kind !== "declared" ||
    reparsed.declarationDigest !== selection.declarationDigest ||
    makeDeclarationDigestFromChecks(selection.checks) !==
      selection.declarationDigest
  ) {
    throw new Error("Declared check selection failed integrity validation.");
  }
  return selection;
}

/** Refuses a pin with more rows than the ledger may have checks. */
function _assertPinRowLimit(
  options: Readonly<{ rows: BaselinePin["rows"]; maxChecks: number }>,
): void {
  if ((options.rows?.length ?? 0) > options.maxChecks) {
    throw new Error(`Pinned baseline has more than ${options.maxChecks} rows.`);
  }
}

/** Validates and normalizes an optional saved `BaselinePin` for reload. */
export function parseExpectedPin(
  options: Readonly<{
    expected: Readonly<BaselinePin>;
    sourceId: string;
    maxChecks?: number;
  }>,
): ParsedExpectedPin {
  const { maxChecks = MAX_DECLARED_CHECKS } = options;
  const parsed = _BASELINE_PIN_SCHEMA.parse(options.expected);
  _assertPinRowLimit({ rows: parsed.rows, maxChecks });
  if (parsed.sourceId !== options.sourceId) {
    throw new Error("Pinned baseline sourceId does not match requested ID.");
  }
  return {
    sourceId: parsed.sourceId,
    treeDigest: parsed.treeDigest,
    startedAt: parsed.startedAt,
    endedAt: parsed.endedAt,
    guardsDirectoryIdentity:
      parsed.artifacts.guardsDirectoryIdentity === undefined
        ? undefined
        : createFileIdentityFromDecimalIdentity(
            parsed.artifacts.guardsDirectoryIdentity,
          ),
    runDirectoryIdentity:
      parsed.artifacts.runDirectoryIdentity === undefined
        ? undefined
        : createFileIdentityFromDecimalIdentity(
            parsed.artifacts.runDirectoryIdentity,
          ),
    manifest: {
      identity: createFileIdentityFromDecimalIdentity(
        parsed.artifacts.manifest.identity,
      ),
      sha256: parsed.artifacts.manifest.sha256,
    },
    ledger: {
      identity: createFileIdentityFromDecimalIdentity(
        parsed.artifacts.ledger.identity,
      ),
      sha256: parsed.artifacts.ledger.sha256,
    },
    rows: parsed.rows,
  };
}
