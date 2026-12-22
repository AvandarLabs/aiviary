import { join } from "node:path";
import { assertValidatedPrivateRunDirectory } from "../../checkpoint/storageHelpers/storageHelpers.ts";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import {
  makeEffectiveLedgerIo,
  readAndVerifyManifest,
} from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  LEDGER_FILENAME,
  encodeLedgerRecordLine,
  isKnownTreeDigest,
} from "../recordsHelpers/recordsHelpers.ts";
import type {
  Evidence,
  EvidenceRef,
  EvidenceRun,
  Ledger,
  LedgerWrittenTracker,
} from "./ledger.types.ts";
import {
  LEDGER_TRACKERS,
  makeExpectedRunRecordFromRun,
  readAndValidateEvidenceWithArtifacts,
} from "./ledgerReadHelpers.ts";
import {
  appendEncodedLedgerLine,
  createOpenLedgerState,
  makeLedgerHandleFromState,
  openExclusiveLedgerFile,
  poisonAndCloseLedger,
} from "./ledgerWriterHelpers.ts";

export type {
  Evidence,
  EvidenceRef,
  EvidenceRun,
  Ledger,
} from "./ledger.types.ts";

/** Checks that `tracker` is registered, published, unpoisoned, and valid. */
function _isTrackerEligibleForFreshness(
  options: Readonly<{
    tracker: LedgerWrittenTracker | undefined;
    expectedIdentity: Readonly<FileIdentity>;
  }>,
): boolean {
  const { tracker, expectedIdentity } = options;
  if (tracker === undefined) {
    return false;
  }
  return (
    areIdentitiesEqual({
      left: expectedIdentity,
      right: tracker.ledgerIdentity,
    }) &&
    !tracker.isPoisoned() &&
    tracker.isFinished() &&
    tracker.isPublished() &&
    !tracker.isPublicationInvalidated()
  );
}

/**
 * Exclusively creates `ledger.jsonl` at mode `0600` in the validated private
 * `<birdHome>/guards/run-<id>/` directory, appends and syncs the Run row,
 * and returns a fail-closed append-only `Ledger` handle.
 *
 * Never truncates, overwrites, or deletes prior history.
 */
export async function openLedger(
  options: Readonly<EvidenceRun>,
): Promise<Ledger> {
  if (LEDGER_TRACKERS.has(options.checkpoint.tree)) {
    throw new Error("Evidence ledger was already opened for this checkpoint.");
  }
  const io = makeEffectiveLedgerIo(options.io);
  const runRecord = makeExpectedRunRecordFromRun(options);
  const runLineBytes = encodeLedgerRecordLine(runRecord);
  const runDirectory = options.checkpoint.directory;
  const verifiedDirectories = await assertValidatedPrivateRunDirectory({
    workspace: options.workspace,
    runDirectory,
    expectedRunDirectoryIdentity: options.checkpoint.tree.runDirectoryIdentity,
    io,
  });
  await readAndVerifyManifest({
    runDirectory,
    workspace: options.workspace,
    checkpoint: options.checkpoint,
    io,
  });
  const ledgerPath = join(runDirectory, LEDGER_FILENAME);
  const { fileHandle, ledgerIdentity } = await openExclusiveLedgerFile({
    ledgerPath,
    io,
  });
  const state = createOpenLedgerState({
    runOptions: options,
    runRecord,
    ledgerPath,
    guardsDirectoryIdentity: verifiedDirectories.guardsDirectoryIdentity,
    fileHandle,
    ledgerIdentity,
    io,
  });
  try {
    await appendEncodedLedgerLine({ state, lineBytes: runLineBytes });
    return makeLedgerHandleFromState(state);
  } catch (error: unknown) {
    await poisonAndCloseLedger(state);
    throw error;
  }
}

/**
 * Reads and validates a finalized private run ledger through bounded no-follow
 * handles, verifying directory and file identities, written bytes, manifest
 * match, strict record sequence, and retained spill integrity.
 *
 * Fails closed by throwing on any missing End, substitution, drift, or error.
 */
export async function readEvidence(
  expected: Readonly<EvidenceRef>,
): Promise<Evidence> {
  const validated = await readAndValidateEvidenceWithArtifacts({
    expected,
    io: makeEffectiveLedgerIo(),
  });
  return validated.evidence;
}

/**
 * Returns `true` only when `expected` references the original registered,
 * published, unpoisoned, non-invalidated `checkpoint.tree` writer tracker,
 * resolves to an intact verified ledger with a complete baseline and at least
 * one all-zero completion pass, and matches a fresh `checkpoint.tree.scan`.
 *
 * Returns `false` on detached trees, invalidated publication, drift, changed
 * declarations, substitution, or any error.
 */
export async function isFresh(
  expected: Readonly<EvidenceRef>,
): Promise<boolean> {
  try {
    const tracker = LEDGER_TRACKERS.get(expected.checkpoint.tree);
    if (
      !_isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      })
    ) {
      return false;
    }
    const evidence = await readEvidence(expected);
    if (
      evidence.end.verdict !== "verified" ||
      evidence.baseline.length !== expected.selection.checks.length ||
      evidence.completions.length === 0 ||
      !isKnownTreeDigest(evidence.end.finalDigest) ||
      !_isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      })
    ) {
      return false;
    }
    const currentDigest = await expected.checkpoint.tree.scan(
      expected.selection.declarationDigest,
    );
    return (
      _isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      }) &&
      isKnownTreeDigest(currentDigest) &&
      currentDigest === evidence.end.finalDigest
    );
  } catch {
    return false;
  }
}
