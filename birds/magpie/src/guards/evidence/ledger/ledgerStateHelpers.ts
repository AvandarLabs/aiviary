import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { FileIdentity } from "../../safety/safety.types.ts";
import type { EffectiveLedgerIo } from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import type { RunRecord } from "../recordsHelpers/recordsHelpers.ts";
import type {
  EvidenceRef,
  EvidenceRun,
  OpenLedgerState,
} from "./ledger.types.ts";
import { LEDGER_TRACKERS } from "./ledgerReadHelpers.ts";

/** Options for initializing mutable open ledger writer state. */
export type CreateOpenLedgerStateOptions = {
  runOptions: Readonly<EvidenceRun>;
  runRecord: RunRecord;
  ledgerPath: string;
  guardsDirectoryIdentity: FileIdentity;
  fileHandle: FileHandle;
  ledgerIdentity: Readonly<FileIdentity>;
  io: EffectiveLedgerIo;
};

/** Closes `state.fileHandle` idempotently at most once. */
export function closeLedgerHandleOnce(state: OpenLedgerState): Promise<void> {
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
export async function poisonAndCloseLedger(
  state: OpenLedgerState,
): Promise<void> {
  state.poisoned = true;
  await closeLedgerHandleOnce(state).catch(() => {
    return undefined;
  });
}

/** Registers running byte-count and SHA-256 verification for `state`. */
function _registerLedgerTracker(state: OpenLedgerState): void {
  LEDGER_TRACKERS.set(state.ref.checkpoint.tree, {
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

/**
 * Initializes `OpenLedgerState` and registers its byte/SHA-256 tracker.
 *
 * Called by `openLedger` after creating the exclusive `ledger.jsonl` handle.
 */
export function createOpenLedgerState(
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
