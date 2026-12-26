import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertPrivateRealDirectory } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../guards/safety/safety.types.ts";
import { assertOwnedBirdHome } from "../planning/sharedHelpers/birdHomeHelpers.ts";
import type {
  EffectiveRecordIo,
  RecordCollection,
  RecordDescriptor,
  RecordDirectoryChainOptions,
  RecordRef,
  VerifiedRecordDirectories,
} from "./privateRecords.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  LOCK_FILENAME,
  PRIVATE_DIR_MODE,
  RECORD_FILE_NAMES,
  RECORD_SUBDIRECTORY_NAMES,
  RECORD_WORDING,
} from "./privateRecords.constants.ts";
import { RecordLockedError } from "./recordLockError.ts";
import {
  assertValidRecordId,
  buildRecordDirectoryLabel,
  buildRecordTitle,
  capitalizeLabel,
} from "./recordPrimitivesHelpers.ts";

/** Recursively writes every byte of `payload`, rejecting short writes. */
export async function writeAllFileBytes(
  options: Readonly<{
    collection: RecordCollection;
    fileHandle: FileHandle;
    payload: Buffer;
    offset?: number;
  }>,
): Promise<void> {
  const { collection, fileHandle, payload, offset = 0 } = options;
  const remainingByteCount = payload.byteLength - offset;
  if (remainingByteCount <= 0) {
    return;
  }
  const { bytesWritten } = await fileHandle.write(
    payload,
    offset,
    remainingByteCount,
  );
  if (
    !Number.isInteger(bytesWritten) ||
    bytesWritten <= 0 ||
    bytesWritten > remainingByteCount
  ) {
    throw new Error(
      `Short or invalid write while writing ${RECORD_WORDING[collection].workflow} file.`,
    );
  }
  return writeAllFileBytes({
    collection,
    fileHandle,
    payload,
    offset: offset + bytesWritten,
  });
}

/** Verifies the owned bird home that every collection lives in. */
async function _assertRecordBirdHome(
  options: Readonly<{ ref: RecordRef; io: EffectiveRecordIo }>,
): Promise<string> {
  const { ref, io } = options;
  const { workflow } = RECORD_WORDING[ref.collection];
  return assertOwnedBirdHome({
    scope: ref.scope,
    io,
    missingIdentityMessage: `${capitalizeLabel(workflow)} storage requires an existing validated birdHome. ${ref.remedy}`,
  });
}

/** Validates `<birdHome>/<collection>/<id>` as private `0700` directories. */
export async function assertRecordDirectoryChain(
  options: Readonly<RecordDirectoryChainOptions>,
): Promise<VerifiedRecordDirectories> {
  const { ref, io } = options;
  const { singular } = RECORD_WORDING[ref.collection];
  const id = assertValidRecordId(ref);
  const birdHome = await _assertRecordBirdHome({ ref, io });
  const collectionDirectory = join(birdHome, ref.collection);
  const collectionDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: collectionDirectory,
    label: `${ref.collection} directory`,
    expectedIdentity: options.expectedCollectionIdentity,
    io,
  });
  const recordDirectory = join(collectionDirectory, id);
  if (
    dirname(recordDirectory) !== collectionDirectory ||
    basename(recordDirectory) !== id
  ) {
    throw new Error(
      `Unsafe ${singular} directory: must reside directly under ${ref.collection}.`,
    );
  }
  const recordDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: recordDirectory,
    label: buildRecordDirectoryLabel(ref.collection),
    expectedIdentity: options.expectedRecordIdentity,
    io,
  });
  return {
    birdHome,
    collectionDirectory,
    collectionDirectoryIdentity,
    recordDirectory,
    recordDirectoryIdentity,
  };
}

/** Fails closed if `.publication-blocked` exists or cannot be inspected. */
export async function assertNoRecordBlockingMarker(
  options: Readonly<{
    ref: RecordDescriptor;
    recordDirectory: string;
    io: EffectiveRecordIo;
  }>,
): Promise<void> {
  const { ref } = options;
  const markerPath = join(options.recordDirectory, BLOCKING_MARKER_FILENAME);
  try {
    await options.io.lstat(markerPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw new Error(
      `Failed to inspect blocking marker for ${RECORD_WORDING[ref.collection].unit} ${ref.id}. ${ref.remedy}`,
      { cause: error },
    );
  }
  throw new Error(
    `${buildRecordTitle(ref)} is blocked after an interrupted publication or uncertain sync. ${ref.remedy}`,
  );
}

/** Verifies `dirHandle` stats remain a real owned `0700` directory. */
function _assertPrivateDirectoryHandleStats(
  options: Readonly<{
    stats: BigIntStats;
    label: string;
    expectedIdentity: Readonly<FileIdentity>;
  }>,
): void {
  const { stats, label, expectedIdentity } = options;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${label}: handle is not a real directory.`);
  }
  if (
    typeof process.getuid === "function" &&
    stats.uid !== BigInt(process.getuid())
  ) {
    throw new Error(`Unsafe ${label}: unexpected directory owner.`);
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(`Unsafe ${label}: directory permissions must be 0700.`);
  }
  if (
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: expectedIdentity,
    })
  ) {
    throw new Error(`Unsafe ${label}: directory handle identity drifted.`);
  }
}

/** Opens and fsyncs a private directory handle, verifying its identity. */
export async function syncPrivateDirectory(
  options: Readonly<{
    directoryPath: string;
    expectedIdentity: Readonly<FileIdentity>;
    label: string;
    io: EffectiveRecordIo;
  }>,
): Promise<void> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_DIRECTORY ?? 0);
  const directoryHandle = await options.io.open(
    options.directoryPath,
    openFlags,
  );
  try {
    const handleStats = await directoryHandle.stat({ bigint: true });
    _assertPrivateDirectoryHandleStats({
      stats: handleStats,
      label: options.label,
      expectedIdentity: options.expectedIdentity,
    });
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
}

/** Verifies no leftover lock, temporary, blocking, or extra files exist. */
export async function assertCleanRecordEntries(
  options: Readonly<{
    ref: RecordDescriptor;
    recordDirectory: string;
    allowLock: boolean;
    io: EffectiveRecordIo;
  }>,
): Promise<void> {
  const { ref, allowLock } = options;
  const entries = await options.io.readdir(options.recordDirectory);
  if (entries.includes(BLOCKING_MARKER_FILENAME)) {
    await assertNoRecordBlockingMarker(options);
  }
  if (!allowLock && entries.includes(LOCK_FILENAME)) {
    throw new RecordLockedError(ref);
  }
  const allowedEntries = new Set<string>([
    ...(allowLock ? [LOCK_FILENAME] : []),
    ...RECORD_FILE_NAMES[ref.collection],
    ...RECORD_SUBDIRECTORY_NAMES[ref.collection],
  ]);
  const unexpectedEntry = entries.find((entry) => {
    return !allowedEntries.has(entry);
  });
  if (unexpectedEntry !== undefined) {
    throw new Error(
      `${buildRecordTitle(ref)} contains blocking, lock, or interrupted artifact ${unexpectedEntry}. ${ref.remedy}`,
    );
  }
}

/** Ensures `<birdHome>/<collection>` exists as a private real directory. */
export async function ensurePrivateCollectionRoot(
  options: Readonly<{ ref: RecordRef; io: EffectiveRecordIo }>,
): Promise<
  Pick<
    VerifiedRecordDirectories,
    "birdHome" | "collectionDirectory" | "collectionDirectoryIdentity"
  >
> {
  const { ref, io } = options;
  const birdHome = await _assertRecordBirdHome({ ref, io });
  const collectionDirectory = join(birdHome, ref.collection);
  try {
    await io.mkdir(collectionDirectory, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw new Error(`Failed to create private ${ref.collection} directory.`, {
        cause: error,
      });
    }
  }
  const collectionDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: collectionDirectory,
    label: `${ref.collection} directory`,
    io,
  });
  return { birdHome, collectionDirectory, collectionDirectoryIdentity };
}

/** Creates one record directory exclusively, refusing an existing one. */
async function _makeExclusiveRecordDirectory(
  options: Readonly<{
    ref: RecordRef;
    recordDirectory: string;
    io: EffectiveRecordIo;
  }>,
): Promise<void> {
  const { ref, recordDirectory, io } = options;
  try {
    await io.mkdir(recordDirectory, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      const { workflow, unit } = RECORD_WORDING[ref.collection];
      throw new Error(
        `${capitalizeLabel(workflow)} ${unit} directory already exists for ${ref.id}. ${ref.remedy}`,
        { cause: error },
      );
    }
    throw new Error(
      `Failed to create exclusive ${buildRecordDirectoryLabel(ref.collection)}.`,
      { cause: error },
    );
  }
}

/** Creates an exclusive `0700` `<birdHome>/<collection>/<id>` directory. */
export async function createRecordDirectory(
  options: Readonly<{ ref: RecordRef; io: EffectiveRecordIo }>,
): Promise<VerifiedRecordDirectories> {
  const { ref, io } = options;
  const id = assertValidRecordId(ref);
  const collectionRoot = await ensurePrivateCollectionRoot({ ref, io });
  const recordDirectory = join(collectionRoot.collectionDirectory, id);
  await _makeExclusiveRecordDirectory({ ref, recordDirectory, io });
  const recordDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: recordDirectory,
    label: buildRecordDirectoryLabel(ref.collection),
    io,
  });
  await syncPrivateDirectory({
    directoryPath: collectionRoot.collectionDirectory,
    expectedIdentity: collectionRoot.collectionDirectoryIdentity,
    label: `${ref.collection} directory`,
    io,
  });
  return { ...collectionRoot, recordDirectory, recordDirectoryIdentity };
}

/** Removes an empty record directory after creation fails to publish. */
export async function cleanupEmptyRecordDirectory(
  options: Readonly<{
    collection: RecordCollection;
    directories: VerifiedRecordDirectories;
    io: EffectiveRecordIo;
  }>,
): Promise<void> {
  const { collection, directories, io } = options;
  try {
    await assertPrivateRealDirectory({
      directoryPath: directories.recordDirectory,
      label: buildRecordDirectoryLabel(collection),
      expectedIdentity: directories.recordDirectoryIdentity,
      io,
    });
    await io.rmdir(directories.recordDirectory);
  } catch {
    // Keep any directory that already recorded a blocking marker or file.
  }
}
