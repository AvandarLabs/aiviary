import { MAX_DECLARED_CHECKS } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { assertValidStorageId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { makeEffectiveLedgerIo } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  createRunRecordSchema,
  type ResultRecord,
  type RunRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  assertCompleteStablePass,
  validateLedgerRecordSequence,
} from "../../guards/evidence/recordValidationHelpers.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  Baseline,
  BaselineRow,
  LoadBaselineOptions,
  LoadedManifestData,
  ParsedExpectedPin,
  PreparedBaselineInputs,
  ValidatedBaselineSummary,
  VerifiedBaselineFiles,
} from "./baseline.types.ts";
import {
  assertDeclaredSelection,
  parseExpectedPin,
} from "./baselineSchemaHelpers.ts";

/** Validates `sourceId`, `selection`, `scope`, and optional `expected` pin. */
export function prepareBaselineInputs(
  options: Readonly<LoadBaselineOptions>,
): PreparedBaselineInputs {
  if (options.sourceId === undefined) {
    throw new Error("Expected explicit baseline sourceId.");
  }
  const { maxChecks = MAX_DECLARED_CHECKS } = options;
  const selection = assertDeclaredSelection({
    selection: options.selection,
    maxChecks,
  });
  const sourceId = assertValidStorageId({
    identifier: options.sourceId,
    label: "baseline run",
  });
  if (options.scope.git.status === "error") {
    throw new Error(options.scope.git.reason);
  }
  const sourceMode = options.scope.git.status === "repo" ? "git" : "plain";
  const expectedPin =
    options.expected === undefined
      ? undefined
      : parseExpectedPin({ expected: options.expected, sourceId, maxChecks });
  return {
    scope: options.scope,
    selection,
    sourceId,
    sourceMode,
    expectedPin,
    maxChecks,
    io: makeEffectiveLedgerIo(options.io),
    gitEnv: options.gitEnv,
  };
}

/**
 * Independently builds the expected Run row from scope, manifest, and checks.
 *
 * Shared with the reader of build steps, which also accepts incomplete passes.
 */
export function createExpectedRunRecord(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    manifestData: LoadedManifestData;
    startedAt: string;
  }>,
): RunRecord {
  const { prepared, manifestData, startedAt } = options;
  return createRunRecordSchema(prepared.maxChecks).parse({
    version: LEDGER_RECORD_VERSION,
    type: "run",
    runId: prepared.sourceId,
    cwd: prepared.scope.cwd,
    cwdIdentity: createDecimalIdentityFromFileIdentity(
      prepared.scope.cwdIdentity,
    ),
    sourceMode: prepared.sourceMode,
    omissions: { ...manifestData.manifest.omissions },
    manifest: MANIFEST_RELATIVE_PATH,
    manifestIdentity: createDecimalIdentityFromFileIdentity(
      manifestData.identity,
    ),
    manifestSha256: manifestData.sha256,
    checks: prepared.selection.checks.map((check) => {
      return { id: check.id, command: check.command };
    }),
    declarationDigest: prepared.selection.declarationDigest,
    startedAt,
  });
}

/** Projects attempt-zero records down to check IDs, exits, and timestamps. */
function _extractBaselineRows(
  baselineRecords: readonly ResultRecord[],
): BaselineRow[] {
  return baselineRecords.map((record) => {
    if (record.exitCode === undefined) {
      throw new Error("Historical baseline row lacks an ordinary exit code.");
    }
    return {
      id: record.id,
      exitCode: record.exitCode,
      recordedAt: record.recordedAt,
    };
  });
}

/** Checks exact ordered equality between two baseline row lists. */
function _areBaselineRowsEqual(
  options: Readonly<{
    actual: readonly BaselineRow[];
    expected: readonly BaselineRow[];
  }>,
): boolean {
  return (
    options.expected.length === options.actual.length &&
    options.expected.every((expectedRow, index) => {
      const actualRow = options.actual[index];
      return (
        actualRow !== undefined &&
        actualRow.id === expectedRow.id &&
        actualRow.exitCode === expectedRow.exitCode &&
        actualRow.recordedAt === expectedRow.recordedAt
      );
    })
  );
}

/** Confirms freshly validated baseline fields match any pinned expectations. */
function _assertExpectedFieldsMatch(
  options: Readonly<{
    expectedPin: ParsedExpectedPin | undefined;
    baselineDigest: string;
    startedAt: string;
    endedAt: string;
    rows: readonly BaselineRow[];
  }>,
): void {
  const { expectedPin, baselineDigest, startedAt, endedAt, rows } = options;
  if (expectedPin === undefined) {
    return;
  }
  if (
    expectedPin.treeDigest !== undefined &&
    expectedPin.treeDigest !== baselineDigest
  ) {
    throw new Error("Historical baseline tree digest does not match pin.");
  }
  if (
    expectedPin.startedAt !== undefined &&
    expectedPin.startedAt !== startedAt
  ) {
    throw new Error("Historical baseline startedAt does not match pin.");
  }
  if (expectedPin.endedAt !== undefined && expectedPin.endedAt !== endedAt) {
    throw new Error("Historical baseline endedAt does not match pin.");
  }
  if (
    expectedPin.rows !== undefined &&
    !_areBaselineRowsEqual({ actual: rows, expected: expectedPin.rows })
  ) {
    throw new Error("Historical baseline rows do not match pinned rows.");
  }
}

/** Validates decoded ledger records, attempt-zero stability, and pins. */
export function validateBaselineRecords(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    files: VerifiedBaselineFiles;
  }>,
): ValidatedBaselineSummary {
  const { prepared, files } = options;
  const firstRecord = files.ledgerData.records[0];
  if (firstRecord === undefined || firstRecord.type !== "run") {
    throw new Error("Ledger must begin with a Run record.");
  }
  const expectedRun = createExpectedRunRecord({
    prepared,
    manifestData: files.manifestData,
    startedAt: prepared.expectedPin?.startedAt ?? firstRecord.startedAt,
  });
  const validated = validateLedgerRecordSequence({
    records: files.ledgerData.records,
    expectedRun,
  });
  const baselineDigest = assertCompleteStablePass({
    passRows: validated.baseline,
    expectedRun,
    label: "baseline",
  });
  const rows = _extractBaselineRows(validated.baseline);
  _assertExpectedFieldsMatch({
    expectedPin: prepared.expectedPin,
    baselineDigest,
    startedAt: validated.run.startedAt,
    endedAt: validated.end.endedAt,
    rows,
  });
  return {
    baselineDigest,
    startedAt: validated.run.startedAt,
    endedAt: validated.end.endedAt,
    rows,
    results: validated.results,
  };
}

/** Assembles the safe public `Baseline` record from verified components. */
export function createBaselineFromVerifiedHistory(
  options: Readonly<{
    sourceId: string;
    files: VerifiedBaselineFiles;
    summary: ValidatedBaselineSummary;
  }>,
): Baseline {
  const { directories, manifestData, ledgerData } = options.files;
  return {
    sourceId: options.sourceId,
    treeDigest: options.summary.baselineDigest,
    startedAt: options.summary.startedAt,
    endedAt: options.summary.endedAt,
    artifacts: {
      guardsDirectoryIdentity: createDecimalIdentityFromFileIdentity(
        directories.guardsDirectoryIdentity,
      ),
      runDirectoryIdentity: createDecimalIdentityFromFileIdentity(
        directories.runDirectoryIdentity,
      ),
      manifest: {
        identity: createDecimalIdentityFromFileIdentity(manifestData.identity),
        sha256: manifestData.sha256,
      },
      ledger: {
        identity: createDecimalIdentityFromFileIdentity(ledgerData.identity),
        sha256: ledgerData.sha256,
      },
    },
    rows: options.summary.rows,
  };
}
