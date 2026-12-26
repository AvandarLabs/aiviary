import { basename, join } from "node:path";
import type {
  Checkpoint,
  TreeIdentity,
} from "../../checkpoint/checkpoint.types.ts";
import {
  assertValidatedPrivateRunDirectory,
  type ValidatedPrivateRunDirectory,
} from "../../checkpoint/storageHelpers/storageHelpers.ts";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
} from "../declarations/declarationsHelpers.ts";
import {
  MAX_LEDGER_BYTES,
  extractRetainedSpills,
  readAndVerifyManifest,
  readBoundedPrivateFile,
  verifyRetainedSpills,
  type EffectiveLedgerIo,
} from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  LEDGER_FILENAME,
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  createRunRecordSchema,
  decodeLedgerLines,
  type DeclaredSelection,
  type ResultRecord,
  type RunRecord,
} from "../recordsHelpers/recordsHelpers.ts";
import { validateLedgerRecordSequence } from "../recordValidationHelpers.ts";
import type {
  EvidenceRef,
  LedgerWrittenTracker,
  ValidatedEvidenceWithArtifacts,
} from "./ledger.types.ts";

/** Process-local writer verification registry keyed by `checkpoint.tree`. */
export const LEDGER_TRACKERS = new WeakMap<
  TreeIdentity,
  LedgerWrittenTracker
>();

/**
 * Returns the SHA-256 of the bytes that this process wrote to a run's ledger,
 * once its End is written.
 */
export function getFinishedLedgerSha256(
  tree: TreeIdentity,
): string | undefined {
  const tracker = LEDGER_TRACKERS.get(tree);
  return tracker?.isFinished() === true ? tracker.getSha256() : undefined;
}

type ExpectedRunRecordOptions = {
  selection: DeclaredSelection;
  workspace: Workspace;
  checkpoint: Checkpoint;
  startedAt: string;
};

type AssertTrackerBytesMatchOptions = {
  tracker: LedgerWrittenTracker | undefined;
  expectedIdentity: Readonly<FileIdentity>;
  byteLength: number;
  actualSha256: string;
};

type LoadedVerifiedLedgerBytes = {
  ledgerPath: string;
  rawBytes: Buffer;
  identity: FileIdentity;
  guardsDirectoryIdentity: FileIdentity;
  manifestByteLength: bigint;
};

type LoadVerifiedLedgerBytesOptions = {
  expected: Readonly<EvidenceRef>;
  tracker: LedgerWrittenTracker | undefined;
  io: EffectiveLedgerIo;
};

/**
 * Re-validates declared checks and builds the canonical expected Run row.
 *
 * Shared by `openLedger` and `readEvidence`.
 */
export function makeExpectedRunRecordFromRun(
  options: Readonly<ExpectedRunRecordOptions>,
): RunRecord {
  const { selection, workspace, checkpoint, startedAt } = options;
  if (selection.kind !== "declared") {
    throw new Error("Evidence ledger requires a declared check selection.");
  }
  const reparsed = createSelectionFromChecks({
    checks: selection.checks,
    maxChecks: MAX_LEDGER_CHECKS,
  });
  if (
    reparsed.kind !== "declared" ||
    reparsed.declarationDigest !== selection.declarationDigest
  ) {
    throw new Error("Declared check selection failed integrity validation.");
  }
  const expectedDirectoryName = `run-${checkpoint.tree.runId}`;
  if (basename(checkpoint.directory) !== expectedDirectoryName) {
    throw new Error("Checkpoint directory basename does not match runId.");
  }
  return createRunRecordSchema(MAX_LEDGER_CHECKS).parse({
    version: LEDGER_RECORD_VERSION,
    type: "run",
    runId: checkpoint.tree.runId,
    cwd: workspace.cwd,
    cwdIdentity: {
      dev: workspace.cwdIdentity.dev.toString(10),
      ino: workspace.cwdIdentity.ino.toString(10),
    },
    sourceMode: checkpoint.tree.sourceMode,
    omissions: { ...checkpoint.tree.omissions },
    manifest: MANIFEST_RELATIVE_PATH,
    manifestIdentity: {
      dev: checkpoint.tree.manifestIdentity.dev.toString(10),
      ino: checkpoint.tree.manifestIdentity.ino.toString(10),
    },
    manifestSha256: checkpoint.tree.manifestSha256,
    checks: selection.checks.map((check) => {
      return { id: check.id, command: check.command };
    }),
    declarationDigest: selection.declarationDigest,
    startedAt,
  });
}

/** Verifies the expected private run directory chain for `expected`. */
function _assertExpectedRunDirectory(
  options: Readonly<{
    expected: Readonly<EvidenceRef>;
    expectedGuardsIdentity?: Readonly<FileIdentity>;
    io: EffectiveLedgerIo;
  }>,
): Promise<ValidatedPrivateRunDirectory> {
  return assertValidatedPrivateRunDirectory({
    workspace: options.expected.workspace,
    runDirectory: options.expected.checkpoint.directory,
    expectedRunDirectoryIdentity:
      options.expected.checkpoint.tree.runDirectoryIdentity,
    expectedGuardsIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
}

/** Validates tracker identity and finalized state before reading bytes. */
function _assertTrackerFinalizedForRead(
  options: Readonly<{
    tracker: LedgerWrittenTracker | undefined;
    expectedIdentity: Readonly<FileIdentity>;
  }>,
): void {
  const { tracker, expectedIdentity } = options;
  if (tracker === undefined) {
    return;
  }
  if (
    !areIdentitiesEqual({
      left: expectedIdentity,
      right: tracker.ledgerIdentity,
    })
  ) {
    throw new Error(
      "Evidence ledger identity does not match original run ledger.",
    );
  }
  if (tracker.isPoisoned() || !tracker.isFinished()) {
    throw new Error("Evidence ledger is unfinalized or poisoned.");
  }
}

/** Validates tracker state and verifies read bytes against written SHA-256. */
function _assertTrackerBytesMatch(
  options: Readonly<AssertTrackerBytesMatchOptions>,
): void {
  const { tracker, expectedIdentity, byteLength, actualSha256 } = options;
  if (tracker === undefined) {
    return;
  }
  _assertTrackerFinalizedForRead({ tracker, expectedIdentity });
  if (
    BigInt(byteLength) !== tracker.getBytesWritten() ||
    actualSha256 !== tracker.getSha256()
  ) {
    throw new Error(
      "Evidence ledger bytes do not match original written run history.",
    );
  }
}

/** Reads verified ledger bytes and rechecks directory chain and manifest. */
async function _loadVerifiedLedgerBytes(
  options: Readonly<LoadVerifiedLedgerBytesOptions>,
): Promise<LoadedVerifiedLedgerBytes> {
  const { expected, tracker, io } = options;
  const runDirectory = expected.checkpoint.directory;
  const verifiedDirectories = await _assertExpectedRunDirectory({
    expected,
    expectedGuardsIdentity: tracker?.guardsDirectoryIdentity,
    io,
  });
  const manifestByteLength = await readAndVerifyManifest({
    runDirectory,
    workspace: expected.workspace,
    checkpoint: expected.checkpoint,
    io,
  });
  const ledgerPath = join(runDirectory, LEDGER_FILENAME);
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: ledgerPath,
    label: "evidence ledger",
    maxBytes: MAX_LEDGER_BYTES,
    expectedIdentity: expected.ledgerIdentity,
    io,
  });
  await _assertExpectedRunDirectory({
    expected,
    expectedGuardsIdentity: verifiedDirectories.guardsDirectoryIdentity,
    io,
  });
  _assertTrackerBytesMatch({
    tracker,
    expectedIdentity: expected.ledgerIdentity,
    byteLength: rawBytes.byteLength,
    actualSha256: sha256,
  });
  return {
    ledgerPath,
    rawBytes,
    identity,
    guardsDirectoryIdentity: verifiedDirectories.guardsDirectoryIdentity,
    manifestByteLength,
  };
}

/**
 * Verifies referenced spills and rechecks the private run directory chain.
 *
 * Shared by ledger pending verification and finalized read-back validation.
 */
export async function verifySpillsAndDirectoryChain(
  options: Readonly<{
    expected: Readonly<EvidenceRef>;
    results: readonly ResultRecord[];
    expectedGuardsIdentity: FileIdentity;
    io: EffectiveLedgerIo;
  }>,
): Promise<FileIdentity | undefined> {
  const { expected, results, expectedGuardsIdentity, io } = options;
  const spills = extractRetainedSpills(results);
  if (spills.length === 0) {
    return undefined;
  }
  const spillsDirectoryIdentity = await verifyRetainedSpills({
    runDirectory: expected.checkpoint.directory,
    spills,
    io,
  });
  await _assertExpectedRunDirectory({
    expected,
    expectedGuardsIdentity,
    io,
  });
  return spillsDirectoryIdentity;
}

/**
 * Reads and validates a finalized ledger and returns verified evidence plus
 * verified manifest byte length and spills directory identity.
 *
 * Called by `ledger.finish` read-back and `readEvidence`.
 */
export async function readAndValidateEvidenceWithArtifacts(
  options: Readonly<{ expected: Readonly<EvidenceRef>; io: EffectiveLedgerIo }>,
): Promise<ValidatedEvidenceWithArtifacts> {
  const { expected, io } = options;
  const expectedRun = makeExpectedRunRecordFromRun(expected);
  const tracker = LEDGER_TRACKERS.get(expected.checkpoint.tree);
  _assertTrackerFinalizedForRead({
    tracker,
    expectedIdentity: expected.ledgerIdentity,
  });
  const {
    ledgerPath,
    rawBytes,
    identity,
    guardsDirectoryIdentity,
    manifestByteLength,
  } = await _loadVerifiedLedgerBytes({ expected, tracker, io });
  const records = decodeLedgerLines({ rawBytes, maxChecks: MAX_LEDGER_CHECKS });
  const validated = validateLedgerRecordSequence({ records, expectedRun });
  const spillsDirectoryIdentity = await verifySpillsAndDirectoryChain({
    expected,
    results: validated.results,
    expectedGuardsIdentity:
      tracker?.guardsDirectoryIdentity ?? guardsDirectoryIdentity,
    io,
  });
  return {
    evidence: {
      ...validated,
      verdict: validated.end.verdict,
      finalDigest: validated.end.finalDigest,
      ledgerPath,
      ledgerIdentity: identity,
    },
    manifestByteLength,
    spillsDirectoryIdentity,
  };
}
