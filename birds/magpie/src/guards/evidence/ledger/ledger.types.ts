import type { Hash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";
import type {
  EffectiveLedgerIo,
  LedgerIo,
} from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import type {
  CheckResult,
  DeclaredSelection,
  End,
  EndRecord,
  EvidenceVerdict,
  ResultRecord,
  RunRecord,
  TreeDigestOrUnknown,
} from "../recordsHelpers/recordsHelpers.ts";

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

/** Process-local writer verification state keyed by `checkpoint.tree`. */
export type LedgerWrittenTracker = {
  ledgerIdentity: Readonly<FileIdentity>;
  guardsDirectoryIdentity: FileIdentity;
  getBytesWritten: () => bigint;
  getSha256: () => string;
  isFinished: () => boolean;
  isPublished: () => boolean;
  isPoisoned: () => boolean;
  isPublicationInvalidated: () => boolean;
};

/** Validated evidence along with verified manifest and spill directory meta. */
export type ValidatedEvidenceWithArtifacts = {
  evidence: Evidence;
  manifestByteLength: bigint;
  spillsDirectoryIdentity: FileIdentity | undefined;
};

/** Mutable internal state owned by one open `Ledger` writer handle. */
export type OpenLedgerState = {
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
