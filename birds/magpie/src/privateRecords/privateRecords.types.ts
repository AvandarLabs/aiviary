import type {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../guards/safety/safety.types.ts";

/** Private record collections kept directly under a bird's home. */
export type RecordCollection = "plans" | "builds";

/** Names one record, plus the recovery advice its errors end with. */
export type RecordDescriptor = Readonly<{
  collection: RecordCollection;
  id: string;
  remedy: string;
}>;

/** Points at one record inside a validated workspace scope. */
export type RecordRef = RecordDescriptor & Readonly<{ scope: WorkspaceScope }>;

/** Words that name one collection's records in labels and errors. */
export type RecordWording = {
  /** Names the files and temps: "planning draft", "planning run". */
  workflow: string;
  /** Names the directory: "plan run directory". */
  singular: string;
  /** Names one record: "run". */
  unit: string;
};

/** Optional filesystem overrides injected for deterministic fault tests. */
export type RecordIo = {
  open?: typeof open;
  lstat?: typeof lstat;
  realpath?: typeof realpath;
  mkdir?: typeof mkdir;
  rename?: typeof rename;
  link?: typeof link;
  unlink?: typeof unlink;
  readdir?: typeof readdir;
  rmdir?: typeof rmdir;
};

/** Fully defaulted filesystem operations used by private record modules. */
export type EffectiveRecordIo = Required<RecordIo>;

/** Verified `<birdHome>/<collection>/<id>` directory chain identities. */
export type VerifiedRecordDirectories = {
  birdHome: string;
  collectionDirectory: string;
  collectionDirectoryIdentity: FileIdentity;
  recordDirectory: string;
  recordDirectoryIdentity: FileIdentity;
};

/** Active exclusive lock handle bound to one record directory. */
export type HeldRecordLock = {
  directories: VerifiedRecordDirectories;
  lockPath: string;
  lockIdentity: FileIdentity;
  markAmbiguous: (stage: string) => void;
};

/** Identity and SHA-256 of one published private record file. */
export type PublishedRecordFile = {
  identity: FileIdentity;
  sha256: string;
};

/** Options for validating `<birdHome>/<collection>/<id>` directories. */
export type RecordDirectoryChainOptions = {
  ref: RecordRef;
  expectedCollectionIdentity?: Readonly<FileIdentity>;
  expectedRecordIdentity?: Readonly<FileIdentity>;
  io: EffectiveRecordIo;
};

/** Options for running one mutating callback under the record lock. */
export type WithRecordLockOptions<TResult> = RecordDirectoryChainOptions & {
  run: (lock: HeldRecordLock) => Promise<TResult>;
};

/** The held record that every temporary file and publication belongs to. */
export type HeldRecordContext = {
  ref: RecordRef;
  lock: HeldRecordLock;
  io: EffectiveRecordIo;
};

/**
 * Options for writing one record file under the held lock.
 *
 * `filePrefix` names the temporary file, labels and stage, and defaults to
 * `fileName` without `.json`. `maxBytes` defaults to the payload's own size.
 */
export type WriteRecordFileOptions = HeldRecordContext & {
  fileName: string;
  filePrefix?: string;
  payload: Buffer;
  maxBytes?: number;
};

/** Options for publishing one immutable record file via `link`. */
export type PublishExclusiveRecordFileOptions = WriteRecordFileOptions & {
  signal?: AbortSignal;
  beforeLink?: () => Promise<void> | void;
};
