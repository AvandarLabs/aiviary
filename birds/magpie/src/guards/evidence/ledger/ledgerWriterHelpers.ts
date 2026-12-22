import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  assertPrivateRegularFileStats,
  assertValidatedPrivateRunDirectory,
} from "../../checkpoint/storageHelpers/storageHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import {
  readAndVerifyManifest,
  verifyOpenLedgerHandle,
  verifyPublishedArtifacts,
  writeAllHandleBytes,
  type EffectiveLedgerIo,
} from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  END_RECORD_SCHEMA,
  LEDGER_RECORD_VERSION,
  RESULT_RECORD_SCHEMA,
  encodeLedgerRecordLine,
  type CheckResult,
  type End,
} from "../recordsHelpers/recordsHelpers.ts";
import {
  validateIncrementalResult,
  validateLedgerRecordSequence,
} from "../recordValidationHelpers.ts";
import type { Evidence, Ledger, OpenLedgerState } from "./ledger.types.ts";
import {
  readAndValidateEvidenceWithArtifacts,
  verifySpillsAndDirectoryChain,
} from "./ledgerReadHelpers.ts";
import {
  closeLedgerHandleOnce,
  createOpenLedgerState,
  poisonAndCloseLedger,
} from "./ledgerStateHelpers.ts";

export { createOpenLedgerState, poisonAndCloseLedger };

const _PRIVATE_FILE_MODE = 0o600;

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
export async function appendEncodedLedgerLine(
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
      await poisonAndCloseLedger(state);
    }
    throw new Error("Evidence ledger is closed, finalized, or poisoned.");
  }
  const pending = (async (): Promise<TResult> => {
    try {
      return await operation();
    } catch (error: unknown) {
      await poisonAndCloseLedger(state);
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
export async function openExclusiveLedgerFile(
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
  await appendEncodedLedgerLine({ state, lineBytes });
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
  await appendEncodedLedgerLine({ state, lineBytes });
  if (state.poisoned) {
    throw new Error("Evidence ledger was closed or poisoned during finish.");
  }
  state.finished = true;
  await closeLedgerHandleOnce(state);
  const validated = await readAndValidateEvidenceWithArtifacts({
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
  await verifySpillsAndDirectoryChain({
    expected: state.ref,
    results: state.results,
    expectedGuardsIdentity: state.guardsDirectoryIdentity,
    io: state.io,
  });
}

/** Builds the public `Ledger` handle backed by `state`. */
export function makeLedgerHandleFromState(state: OpenLedgerState): Ledger {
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
      await closeLedgerHandleOnce(state);
    },
  };
}
