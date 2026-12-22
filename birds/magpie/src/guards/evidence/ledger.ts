import { createHash, type Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  Checkpoint,
  TreeIdentity,
} from "../checkpoint/checkpoint.types.ts";
import {
  assertPrivateRegularFileStats,
  assertValidatedPrivateRunDirectory,
  type ValidatedPrivateRunDirectory,
} from "../checkpoint/storageHelpers.ts";
import { areIdentitiesEqual } from "../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import { parseChecks } from "./declarations.ts";
import {
  MAX_LEDGER_BYTES,
  extractRetainedSpills,
  makeEffectiveLedgerIo,
  readAndVerifyManifest,
  readBoundedPrivateFile,
  verifyOpenLedgerHandle,
  verifyPublishedArtifacts,
  verifyRetainedSpills,
  writeAllHandleBytes,
  type EffectiveLedgerIo,
  type LedgerIo,
} from "./ledgerIoHelpers.ts";
import {
  END_RECORD_SCHEMA,
  LEDGER_FILENAME,
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  RESULT_RECORD_SCHEMA,
  RUN_RECORD_SCHEMA,
  decodeLedgerLines,
  encodeLedgerRecordLine,
  isKnownTreeDigest,
  type CheckResult,
  type DeclaredSelection,
  type End,
  type EndRecord,
  type EvidenceVerdict,
  type ResultRecord,
  type RunRecord,
  type TreeDigestOrUnknown,
} from "./records.ts";
import {
  validateIncrementalResult,
  validateLedgerRecordSequence,
} from "./recordValidationHelpers.ts";

const _PRIVATE_FILE_MODE = 0o600;

/** Inputs required to open a private append-only ledger for one Magpie run. */
export type EvidenceRun = {
  selection: DeclaredSelection;
  workspace: Workspace;
  checkpoint: Checkpoint;
  startedAt: string;
  io?: Readonly<LedgerIo>;
};

/** Immutable run reference pairing expected scope with ledger inode. */
export type EvidenceRef = Readonly<{
  selection: DeclaredSelection;
  workspace: Workspace;
  checkpoint: Checkpoint;
  startedAt: string;
  ledgerIdentity: Readonly<FileIdentity>;
}>;

/** Open private append-only evidence ledger handle for one run. */
export type Ledger = {
  path: string;
  ref: EvidenceRef;
  append: (result: Readonly<CheckResult>) => Promise<void>;
  verifyPending: () => Promise<void>;
  finish: (end: Readonly<End>) => Promise<Evidence>;
  verifyPublishedArtifacts: () => Promise<void>;
  acceptPublication: () => boolean;
  invalidatePublication: () => void;
  close: () => Promise<void>;
};

/** Validated durable evidence decoded from a finalized private run ledger. */
export type Evidence = {
  run: RunRecord;
  baseline: ResultRecord[];
  completions: ResultRecord[][];
  results: ResultRecord[];
  end: EndRecord;
  verdict: EvidenceVerdict;
  finalDigest: TreeDigestOrUnknown;
  ledgerPath: string;
  ledgerIdentity: FileIdentity;
};

type LedgerWrittenTracker = {
  ledgerIdentity: Readonly<FileIdentity>;
  guardsDirectoryIdentity: FileIdentity;
  getBytesWritten: () => bigint;
  getSha256: () => string;
  isFinished: () => boolean;
  isPublished: () => boolean;
  isPoisoned: () => boolean;
  isPublicationInvalidated: () => boolean;
};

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

type VerifySpillsAndDirectoryChainOptions = {
  expected: Readonly<EvidenceRef>;
  results: readonly ResultRecord[];
  expectedGuardsIdentity: FileIdentity;
  io: EffectiveLedgerIo;
};

type LoadedVerifiedLedgerBytes = {
  ledgerPath: string;
  rawBytes: Buffer;
  identity: FileIdentity;
  guardsDirectoryIdentity: FileIdentity;
  manifestByteLength: bigint;
};

type ValidatedEvidenceWithArtifacts = {
  evidence: Evidence;
  manifestByteLength: bigint;
  spillsDirectoryIdentity: FileIdentity | undefined;
};

type LoadVerifiedLedgerBytesOptions = {
  expected: Readonly<EvidenceRef>;
  tracker: LedgerWrittenTracker | undefined;
  io: EffectiveLedgerIo;
};

type CreateOpenLedgerStateOptions = {
  runOptions: Readonly<EvidenceRun>;
  runRecord: RunRecord;
  ledgerPath: string;
  guardsDirectoryIdentity: FileIdentity;
  fileHandle: FileHandle;
  ledgerIdentity: Readonly<FileIdentity>;
  io: EffectiveLedgerIo;
};

type OpenLedgerState = {
  ledgerPath: string;
  runRecord: RunRecord;
  ref: EvidenceRef;
  guardsDirectoryIdentity: FileIdentity;
  io: EffectiveLedgerIo;
  fileHandle: FileHandle | undefined;
  closePromise: Promise<void> | undefined;
  inFlight: Promise<void> | undefined;
  bytesWritten: bigint;
  hasher: Hash;
  results: ResultRecord[];
  finished: boolean;
  readBackVerified: boolean;
  provisionalVerdict: EvidenceVerdict | undefined;
  manifestByteLength: bigint | undefined;
  spillsDirectoryIdentity: FileIdentity | undefined;
  published: boolean;
  poisoned: boolean;
  publicationInvalidated: boolean;
};

const _LEDGER_TRACKERS = new WeakMap<TreeIdentity, LedgerWrittenTracker>();

/** Re-validates declared checks and builds the canonical expected Run row. */
function _buildExpectedRunRecord(
  options: Readonly<ExpectedRunRecordOptions>,
): RunRecord {
  const { selection, workspace, checkpoint, startedAt } = options;
  if (selection.kind !== "declared") {
    throw new Error("Evidence ledger requires a declared check selection.");
  }
  const reparsed = parseChecks(JSON.stringify(selection.checks));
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
  return RUN_RECORD_SCHEMA.parse({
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

/** Closes `state.fileHandle` idempotently at most once. */
function _closeLedgerHandleOnce(state: OpenLedgerState): Promise<void> {
  if (state.closePromise !== undefined) {
    return state.closePromise;
  }
  const handle = state.fileHandle;
  state.fileHandle = undefined;
  state.closePromise =
    handle === undefined ? Promise.resolve() : handle.close();
  return state.closePromise;
}

/** Poisons a ledger state and closes its handle without deleting history. */
async function _poisonAndCloseLedger(state: OpenLedgerState): Promise<void> {
  state.poisoned = true;
  await _closeLedgerHandleOnce(state).catch(() => {
    return undefined;
  });
}

/** Verifies private directories and open handle before or after one write. */
async function _verifyWriterIntegrity(state: OpenLedgerState): Promise<void> {
  const handle = state.fileHandle;
  if (handle === undefined) {
    throw new Error("Evidence ledger handle is already closed.");
  }
  await assertValidatedPrivateRunDirectory({
    workspace: state.ref.workspace,
    runDirectory: state.ref.checkpoint.directory,
    expectedRunDirectoryIdentity:
      state.ref.checkpoint.tree.runDirectoryIdentity,
    expectedGuardsIdentity: state.guardsDirectoryIdentity,
    io: state.io,
  });
  await verifyOpenLedgerHandle({
    ledgerPath: state.ledgerPath,
    fileHandle: handle,
    ledgerIdentity: state.ref.ledgerIdentity,
    expectedBytes: state.bytesWritten,
    io: state.io,
  });
}

/** Appends one encoded line with pre/post directory, handle, and sync. */
async function _appendEncodedLine(
  options: Readonly<{ state: OpenLedgerState; lineBytes: Buffer }>,
): Promise<void> {
  const { state, lineBytes } = options;
  await _verifyWriterIntegrity(state);
  const handle = state.fileHandle;
  if (handle === undefined) {
    throw new Error("Evidence ledger handle is closed.");
  }
  await writeAllHandleBytes({ fileHandle: handle, payload: lineBytes });
  await handle.sync();
  state.bytesWritten += BigInt(lineBytes.byteLength);
  state.hasher.update(lineBytes);
  await _verifyWriterIntegrity(state);
}

/** Runs one exclusive writer mutation, poisoning and closing on any failure. */
async function _runExclusiveWrite<TResult>(
  options: Readonly<{
    state: OpenLedgerState;
    operation: () => Promise<TResult>;
  }>,
): Promise<TResult> {
  const { state, operation } = options;
  if (
    state.poisoned ||
    state.finished ||
    state.fileHandle === undefined ||
    state.inFlight !== undefined
  ) {
    if (!state.finished) {
      state.poisoned = true;
      if (state.inFlight !== undefined) {
        await state.inFlight;
      }
      await _poisonAndCloseLedger(state);
    }
    throw new Error("Evidence ledger is closed, finalized, or poisoned.");
  }
  const pending = (async (): Promise<TResult> => {
    try {
      return await operation();
    } catch (error: unknown) {
      await _poisonAndCloseLedger(state);
      throw error;
    }
  })();
  state.inFlight = pending.then(
    () => {
      state.inFlight = undefined;
    },
    () => {
      state.inFlight = undefined;
    },
  );
  return pending;
}

/** Opens and verifies a new exclusive `0600` `ledger.jsonl` handle. */
async function _openExclusiveLedgerFile(
  options: Readonly<{ ledgerPath: string; io: EffectiveLedgerIo }>,
): Promise<{ fileHandle: FileHandle; ledgerIdentity: Readonly<FileIdentity> }> {
  const openFlags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_APPEND |
    fsConstants.O_NOFOLLOW |
    fsConstants.O_RDWR;
  const fileHandle = await options.io.open(
    options.ledgerPath,
    openFlags,
    _PRIVATE_FILE_MODE,
  );
  try {
    const [handleStats, pathStats] = await Promise.all([
      fileHandle.stat({ bigint: true }),
      options.io.lstat(options.ledgerPath, { bigint: true }),
    ]);
    const handleIdentity = assertPrivateRegularFileStats({
      stats: handleStats,
      label: "evidence ledger handle",
      expectedSize: 0n,
    });
    assertPrivateRegularFileStats({
      stats: pathStats,
      label: "evidence ledger path",
      expectedIdentity: handleIdentity,
      expectedSize: 0n,
    });
    return { fileHandle, ledgerIdentity: Object.freeze(handleIdentity) };
  } catch (error: unknown) {
    await fileHandle.close().catch(() => {
      return undefined;
    });
    throw error;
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
  if (
    tracker.isPoisoned() ||
    !tracker.isFinished() ||
    BigInt(byteLength) !== tracker.getBytesWritten() ||
    actualSha256 !== tracker.getSha256()
  ) {
    throw new Error(
      "Evidence ledger bytes do not match original written run history.",
    );
  }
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

/** Verifies referenced spills and rechecks the private run directory chain. */
async function _verifySpillsAndDirectoryChain(
  options: Readonly<VerifySpillsAndDirectoryChainOptions>,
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

/** Reads and validates a finalized ledger and returns verified metadata. */
async function _readAndValidateEvidenceWithArtifacts(
  options: Readonly<{ expected: Readonly<EvidenceRef>; io: EffectiveLedgerIo }>,
): Promise<ValidatedEvidenceWithArtifacts> {
  const { expected, io } = options;
  const expectedRun = _buildExpectedRunRecord(expected);
  const tracker = _LEDGER_TRACKERS.get(expected.checkpoint.tree);
  if (tracker !== undefined) {
    if (
      !areIdentitiesEqual({
        left: expected.ledgerIdentity,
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
  const {
    ledgerPath,
    rawBytes,
    identity,
    guardsDirectoryIdentity,
    manifestByteLength,
  } = await _loadVerifiedLedgerBytes({ expected, tracker, io });
  const records = decodeLedgerLines(rawBytes);
  const validated = validateLedgerRecordSequence({ records, expectedRun });
  const spillsDirectoryIdentity = await _verifySpillsAndDirectoryChain({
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

/** Reads and validates a finalized `ledger.jsonl` using the supplied I/O. */
async function _readAndValidateEvidence(
  options: Readonly<{ expected: Readonly<EvidenceRef>; io: EffectiveLedgerIo }>,
): Promise<Evidence> {
  const validated = await _readAndValidateEvidenceWithArtifacts(options);
  return validated.evidence;
}

/** Validates, appends, and syncs one `CheckResult` onto an open ledger. */
async function _appendResultToLedger(
  options: Readonly<{ state: OpenLedgerState; result: Readonly<CheckResult> }>,
): Promise<void> {
  const { state, result } = options;
  const record = RESULT_RECORD_SCHEMA.parse({
    version: LEDGER_RECORD_VERSION,
    type: "result",
    ...result,
  });
  const lineBytes = encodeLedgerRecordLine(record);
  validateIncrementalResult({
    run: state.runRecord,
    previousResults: state.results,
    nextResult: record,
  });
  await _appendEncodedLine({ state, lineBytes });
  if (state.poisoned) {
    throw new Error("Evidence ledger was closed or poisoned during append.");
  }
  state.results.push(record);
}

/** Validates, appends, syncs, closes, and returns provisional `Evidence`. */
async function _finishLedger(
  options: Readonly<{ state: OpenLedgerState; end: Readonly<End> }>,
): Promise<Evidence> {
  const { state, end } = options;
  const endRecord = END_RECORD_SCHEMA.parse({
    version: LEDGER_RECORD_VERSION,
    type: "end",
    ...end,
  });
  const lineBytes = encodeLedgerRecordLine(endRecord);
  validateLedgerRecordSequence({
    records: [state.runRecord, ...state.results, endRecord],
    expectedRun: state.runRecord,
  });
  await _appendEncodedLine({ state, lineBytes });
  if (state.poisoned) {
    throw new Error("Evidence ledger was closed or poisoned during finish.");
  }
  state.finished = true;
  await _closeLedgerHandleOnce(state);
  const validated = await _readAndValidateEvidenceWithArtifacts({
    expected: state.ref,
    io: state.io,
  });
  state.readBackVerified = true;
  state.provisionalVerdict = validated.evidence.verdict;
  state.manifestByteLength = validated.manifestByteLength;
  state.spillsDirectoryIdentity = validated.spillsDirectoryIdentity;
  return validated.evidence;
}

/** Verifies private dirs, manifest, ledger, and spills at owner acceptance. */
async function _verifyPublishedArtifacts(
  state: OpenLedgerState,
): Promise<void> {
  if (
    !state.finished ||
    !state.readBackVerified ||
    state.poisoned ||
    state.publicationInvalidated ||
    state.manifestByteLength === undefined
  ) {
    throw new Error("Evidence ledger is not provisionally verified.");
  }
  await verifyPublishedArtifacts({
    workspace: state.ref.workspace,
    checkpoint: state.ref.checkpoint,
    expectedGuardsIdentity: state.guardsDirectoryIdentity,
    manifestByteLength: state.manifestByteLength,
    ledgerPath: state.ledgerPath,
    ledgerIdentity: state.ref.ledgerIdentity,
    ledgerByteLength: state.bytesWritten,
    ledgerSha256: state.hasher.copy().digest("hex"),
    results: state.results,
    expectedSpillsIdentity: state.spillsDirectoryIdentity,
    io: state.io,
  });
}

/** Synchronously accepts provisional verified publication when eligible. */
function _acceptLedgerPublication(state: OpenLedgerState): boolean {
  if (
    !state.finished ||
    !state.readBackVerified ||
    state.provisionalVerdict !== "verified" ||
    state.poisoned ||
    state.publicationInvalidated
  ) {
    return false;
  }
  state.published = true;
  return true;
}

/** Verifies dirs, open handle, manifest, and spills before finishing. */
async function _verifyPendingLedger(state: OpenLedgerState): Promise<void> {
  if (
    state.poisoned ||
    state.finished ||
    state.fileHandle === undefined ||
    state.inFlight !== undefined
  ) {
    throw new Error("Evidence ledger is closed, finalized, or poisoned.");
  }
  await _verifyWriterIntegrity(state);
  await readAndVerifyManifest({
    runDirectory: state.ref.checkpoint.directory,
    workspace: state.ref.workspace,
    checkpoint: state.ref.checkpoint,
    io: state.io,
  });
  await _verifySpillsAndDirectoryChain({
    expected: state.ref,
    results: state.results,
    expectedGuardsIdentity: state.guardsDirectoryIdentity,
    io: state.io,
  });
}

/** Builds the public `Ledger` handle backed by `state`. */
function _createLedgerHandle(state: OpenLedgerState): Ledger {
  return {
    path: state.ledgerPath,
    ref: state.ref,
    append: (result) => {
      return _runExclusiveWrite({
        state,
        operation: () => {
          return _appendResultToLedger({ state, result });
        },
      });
    },
    verifyPending: () => {
      return _verifyPendingLedger(state);
    },
    finish: (end) => {
      return _runExclusiveWrite({
        state,
        operation: () => {
          return _finishLedger({ state, end });
        },
      });
    },
    verifyPublishedArtifacts: () => {
      return _verifyPublishedArtifacts(state);
    },
    acceptPublication: () => {
      return _acceptLedgerPublication(state);
    },
    invalidatePublication: () => {
      state.publicationInvalidated = true;
      state.published = false;
    },
    close: async () => {
      if (!state.finished) {
        state.poisoned = true;
      }
      if (state.inFlight !== undefined) {
        await state.inFlight;
      }
      await _closeLedgerHandleOnce(state);
    },
  };
}

/** Registers running byte-count and SHA-256 verification for `state`. */
function _registerLedgerTracker(state: OpenLedgerState): void {
  _LEDGER_TRACKERS.set(state.ref.checkpoint.tree, {
    ledgerIdentity: state.ref.ledgerIdentity,
    guardsDirectoryIdentity: state.guardsDirectoryIdentity,
    getBytesWritten: () => {
      return state.bytesWritten;
    },
    getSha256: () => {
      return state.hasher.copy().digest("hex");
    },
    isFinished: () => {
      return state.finished;
    },
    isPublished: () => {
      return state.published;
    },
    isPoisoned: () => {
      return state.poisoned;
    },
    isPublicationInvalidated: () => {
      return state.publicationInvalidated;
    },
  });
}

/** Initializes `OpenLedgerState` and registers its byte/SHA-256 tracker. */
function _createOpenLedgerState(
  options: Readonly<CreateOpenLedgerStateOptions>,
): OpenLedgerState {
  const { runOptions, ledgerIdentity, guardsDirectoryIdentity } = options;
  const ref: EvidenceRef = Object.freeze({
    selection: runOptions.selection,
    workspace: runOptions.workspace,
    checkpoint: runOptions.checkpoint,
    startedAt: runOptions.startedAt,
    ledgerIdentity,
  });
  const state: OpenLedgerState = {
    ledgerPath: options.ledgerPath,
    runRecord: options.runRecord,
    ref,
    guardsDirectoryIdentity,
    io: options.io,
    fileHandle: options.fileHandle,
    closePromise: undefined,
    inFlight: undefined,
    bytesWritten: 0n,
    hasher: createHash("sha256"),
    results: [],
    finished: false,
    readBackVerified: false,
    provisionalVerdict: undefined,
    manifestByteLength: undefined,
    spillsDirectoryIdentity: undefined,
    published: false,
    poisoned: false,
    publicationInvalidated: false,
  };
  _registerLedgerTracker(state);
  return state;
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
  if (_LEDGER_TRACKERS.has(options.checkpoint.tree)) {
    throw new Error("Evidence ledger was already opened for this checkpoint.");
  }
  const io = makeEffectiveLedgerIo(options.io);
  const runRecord = _buildExpectedRunRecord(options);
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
  const { fileHandle, ledgerIdentity } = await _openExclusiveLedgerFile({
    ledgerPath,
    io,
  });
  const state = _createOpenLedgerState({
    runOptions: options,
    runRecord,
    ledgerPath,
    guardsDirectoryIdentity: verifiedDirectories.guardsDirectoryIdentity,
    fileHandle,
    ledgerIdentity,
    io,
  });
  try {
    await _appendEncodedLine({ state, lineBytes: runLineBytes });
    return _createLedgerHandle(state);
  } catch (error: unknown) {
    await _poisonAndCloseLedger(state);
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
  return _readAndValidateEvidence({
    expected,
    io: makeEffectiveLedgerIo(),
  });
}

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
    const tracker = _LEDGER_TRACKERS.get(expected.checkpoint.tree);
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
