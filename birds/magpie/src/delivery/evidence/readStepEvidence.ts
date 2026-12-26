import {
  compareCodeUnits,
  hashTreeRows,
  type TreeRow,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  type Check,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  validateLedgerRecordSequence,
  type ValidatedLedgerRecords,
} from "../../guards/evidence/recordValidationHelpers.ts";
import {
  isKnownTreeDigest,
  type CheckResult,
  type EvidenceVerdict,
  type ResultRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  LoadedManifestData,
  PreparedBaselineInputs,
  VerifiedBaselineFiles,
} from "../../planning/baseline/baseline.types.ts";
import {
  assertPrivateArtifactsStillIntact,
  readVerifiedBaselineFiles,
  verifyBaselineSpills,
} from "../../planning/baseline/baselineFileHelpers.ts";
import {
  createExpectedRunRecord,
  prepareBaselineInputs,
} from "../../planning/baseline/baselineValidationHelpers.ts";
import { scanPlanTree } from "../../planning/workspace/workspaceHelpers.ts";
import type { CheckRow } from "../records/delivery.types.ts";
import { readSeenPaths } from "./seenPathsHelpers.ts";

/** What the checks of one step showed, read from its ledger. */
export type StepEvidence = {
  /** Verdict of the ledger's End. A measurement is always `unverified`. */
  verdict: EvidenceVerdict;
  /** The pass before any model work. */
  startRows: CheckRow[];
  /** The last completion pass, or the starting pass without one. */
  rows: CheckRow[];
  /** The same pass as `rows`, with the end of each check's output. */
  results: CheckResult[];
  repairs: number;
  /** Whether every check of the last pass has an exit code and its output. */
  isComplete: boolean;
  /** Whether no known scan of the last pass differs from another. */
  isTreeStable: boolean;
  /**
   * Whether the working files are still the ones that were last scanned.
   *
   * It is `undefined` if the last pass has no scan to compare with, for example
   * because its first check was refused. That does not mean that files changed.
   */
  isCurrent: boolean | undefined;
};

type StepLedgerOptions = {
  scope: WorkspaceScope;
  /** The step's checks, as the parent knows them. */
  checks: readonly Check[];
  guardRunId: string;
  gitEnv?: Record<string, string>;
};

type ReadStepEvidenceOptions = StepLedgerOptions & {
  /** Hash of the finished ledger, from the step's `settled` status. */
  ledgerSha256: string;
};

/** Refuses ledger contents that do not belong to the parent's own step. */
function _validateStepRecords(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    files: VerifiedBaselineFiles;
  }>,
): ValidatedLedgerRecords {
  const { prepared, files } = options;
  const { records } = files.ledgerData;
  const firstRecord = records[0];
  if (firstRecord?.type !== "run") {
    throw new Error("Ledger must begin with a Run record.");
  }
  return validateLedgerRecordSequence({
    records,
    expectedRun: createExpectedRunRecord({
      prepared,
      manifestData: files.manifestData,
      startedAt: firstRecord.startedAt,
    }),
  });
}

/** Keeps the ID of a result and how its check ended. */
function _resultToCheckRow(result: Readonly<ResultRecord>): CheckRow {
  const { id, exitCode, failureKind } = result;
  return exitCode === undefined ? { id, failureKind } : { id, exitCode };
}

/** Drops the ledger's own fields from a result. */
function _resultRecordToCheckResult(
  record: Readonly<ResultRecord>,
): CheckResult {
  const { version: _version, type: _type, ...result } = record;
  return result;
}

/** Lists the known scans of one pass and its End, oldest first. */
function _getKnownDigests(
  options: Readonly<{ pass: readonly ResultRecord[]; finalDigest: string }>,
): string[] {
  const { pass, finalDigest } = options;
  return [
    ...pass.flatMap((row) => {
      return [row.beforeDigest, row.afterDigest];
    }),
    finalDigest,
  ].filter(isKnownTreeDigest);
}

/** Builds the digest of the files as the run's snapshot saved them. */
function _buildSnapshotDigest(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    manifestData: LoadedManifestData;
  }>,
): string {
  const { prepared, manifestData } = options;
  const rows = manifestData.manifest.entries.map((entry): TreeRow => {
    return entry.status === "absent"
      ? [entry.path, "absent"]
      : [entry.path, "present", entry.mode, entry.size, entry.sha256];
  });
  return hashTreeRows({
    runId: prepared.sourceId,
    workspace: prepared.scope,
    sourceMode: prepared.sourceMode,
    declarationDigest: prepared.selection.declarationDigest,
    rows: rows.sort((left, right) => {
      return compareCodeUnits(left[0], right[0]);
    }),
  });
}

/**
 * Compares the working files with `expectedDigest`, then rechecks files.
 *
 * The child's digests also cover files that came and went, or that Git ignores
 * by now. The child saved their paths, and the scan here looks each one up.
 */
async function _isTreeCurrent(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    files: VerifiedBaselineFiles;
    expectedDigest: string;
  }>,
): Promise<boolean> {
  const { prepared, files, expectedDigest } = options;
  const { scope, sourceId, selection, gitEnv, io } = prepared;
  const seenPaths = await readSeenPaths({
    runDirectory: files.directories.runDirectory,
    io,
  });
  const currentTree = await scanPlanTree({
    scope,
    runId: sourceId,
    declarationDigest: selection.declarationDigest,
    retainedPaths: [...seenPaths, ...files.manifestData.manifestPaths],
    gitEnv,
  });
  await assertPrivateArtifactsStillIntact({ scope, sourceId, io, ...files });
  return currentTree.digest === expectedDigest;
}

/** Describes the last pass of a ledger that the parent accepted. */
function _createEvidenceFromRecords(
  options: Readonly<{
    records: ValidatedLedgerRecords;
    pass: readonly ResultRecord[];
    digests: readonly string[];
    isCurrent: boolean | undefined;
  }>,
): StepEvidence {
  const { records, pass, digests, isCurrent } = options;
  const { run, baseline, end } = records;
  return {
    verdict: end.verdict,
    startRows: baseline.map(_resultToCheckRow),
    rows: pass.map(_resultToCheckRow),
    results: pass.map(_resultRecordToCheckResult),
    repairs: end.repairs,
    isComplete:
      pass.length === run.checks.length &&
      pass.every((row) => {
        return row.exitCode !== undefined && row.spill.status !== "lost";
      }),
    isTreeStable: new Set(digests).size <= 1,
    isCurrent,
  };
}

/** Reads the ledger of a step and checks its private files. */
async function _readStepRecords(
  options: Readonly<StepLedgerOptions & { ledgerSha256?: string }>,
): Promise<{
  prepared: PreparedBaselineInputs;
  files: VerifiedBaselineFiles;
  records: ValidatedLedgerRecords;
}> {
  const { scope, checks, guardRunId, ledgerSha256, gitEnv } = options;
  if (checks.length === 0) {
    throw new Error("A step without checks has no evidence to read.");
  }
  const prepared = prepareBaselineInputs({
    scope,
    selection: createSelectionFromChecks({
      checks,
      maxChecks: MAX_LEDGER_CHECKS,
    }),
    sourceId: guardRunId,
    maxChecks: MAX_LEDGER_CHECKS,
    gitEnv,
  });
  const files = await readVerifiedBaselineFiles(prepared);
  const { directories, ledgerData } = files;
  if (ledgerSha256 !== undefined && ledgerData.sha256 !== ledgerSha256) {
    throw new Error("The ledger was changed after the step ended.");
  }
  const records = _validateStepRecords({ prepared, files });
  await verifyBaselineSpills({
    prepared,
    directories,
    results: records.results,
  });
  return { prepared, files, records };
}

/**
 * Reads the first pass of an older step, with the end of each check's output.
 *
 * It says nothing about the files of today, and nobody saved the ledger's hash.
 * Use it to show output, never to decide what a step proved.
 */
export async function readStepResults(
  options: Readonly<StepLedgerOptions>,
): Promise<CheckResult[]> {
  const { records } = await _readStepRecords(options);
  return records.baseline.map(_resultRecordToCheckResult);
}

/**
 * Reads what a step's checks showed, without trusting the child that ran them.
 *
 * Called by the parent after each step with checks. It returns a pass that did
 * not finish, so that the caller can tell a refusal or a timeout from a red
 * check. It throws when the ledger is missing, was altered since the child
 * finished it, or belongs to another run, folder, or list of checks.
 */
export async function readStepEvidence(
  options: Readonly<ReadStepEvidenceOptions>,
): Promise<StepEvidence> {
  const { prepared, files, records } = await _readStepRecords(options);
  const { manifestData } = files;
  const { baseline, completions, end } = records;
  const lastCompletion = completions.at(-1);
  const pass = lastCompletion ?? baseline;
  const digests = _getKnownDigests({ pass, finalDigest: end.finalDigest });
  // The first pass follows the snapshot directly, so a first check that never
  // ran is compared with the snapshot. A later pass follows model work.
  const expectedDigest =
    digests.at(-1) ??
    (lastCompletion === undefined
      ? _buildSnapshotDigest({ prepared, manifestData })
      : undefined);
  const isCurrent =
    expectedDigest === undefined
      ? undefined
      : await _isTreeCurrent({ prepared, files, expectedDigest });
  return _createEvidenceFromRecords({ records, pass, digests, isCurrent });
}
