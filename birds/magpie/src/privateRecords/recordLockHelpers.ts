import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateRegularFileStats } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { FileIdentity } from "../guards/safety/safety.types.ts";
import type {
  EffectiveRecordIo,
  HeldRecordContext,
  HeldRecordLock,
  RecordCollection,
  RecordRef,
  VerifiedRecordDirectories,
  WithRecordLockOptions,
} from "./privateRecords.types.ts";
import {
  LOCK_FILENAME,
  PRIVATE_FILE_MODE,
  RECORD_WORDING,
} from "./privateRecords.constants.ts";
import { recordBlockingMarker } from "./recordBlockingMarker.ts";
import {
  assertCleanRecordEntries,
  assertNoRecordBlockingMarker,
  assertRecordDirectoryChain,
} from "./recordDirectoryHelpers.ts";
import { RecordLockedError } from "./recordLockError.ts";
import { buildRecordTitle } from "./recordPrimitivesHelpers.ts";

type AmbiguousPublicationState = {
  isAmbiguous: boolean;
  stage: string;
};

/** Builds the label of a record's lock: "planning run lock". */
function _buildLockLabel(collection: RecordCollection): string {
  const { workflow, unit } = RECORD_WORDING[collection];
  return `${workflow} ${unit} lock`;
}

/** Verifies `.lock` and the parent directory chain match held identities. */
export async function assertHeldLockIntact(
  options: Readonly<HeldRecordContext>,
): Promise<void> {
  const { ref, lock, io } = options;
  await assertRecordDirectoryChain({
    ref,
    expectedCollectionIdentity: lock.directories.collectionDirectoryIdentity,
    expectedRecordIdentity: lock.directories.recordDirectoryIdentity,
    io,
  });
  const lockStats = await io.lstat(lock.lockPath, { bigint: true });
  assertPrivateRegularFileStats({
    stats: lockStats,
    label: _buildLockLabel(ref.collection),
    expectedIdentity: lock.lockIdentity,
    expectedSize: 0n,
  });
}

/** Opens `.lock` exclusively with `O_CREAT | O_EXCL | O_NOFOLLOW`. */
async function _openExclusiveLockFile(
  options: Readonly<{
    ref: RecordRef;
    lockPath: string;
    io: EffectiveRecordIo;
  }>,
): Promise<FileHandle> {
  const { ref } = options;
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  try {
    return await options.io.open(
      options.lockPath,
      openFlags,
      PRIVATE_FILE_MODE,
    );
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      throw new RecordLockedError(ref, { cause: error });
    }
    throw new Error(
      `Failed to acquire exclusive ${_buildLockLabel(ref.collection)}.`,
      { cause: error },
    );
  }
}

/** Acquires and verifies the exclusive `.lock` file without stealing locks. */
async function _acquireRecordLock(
  options: Readonly<{
    ref: RecordRef;
    recordDirectory: string;
    io: EffectiveRecordIo;
  }>,
): Promise<{ lockPath: string; lockIdentity: FileIdentity }> {
  const { ref, recordDirectory, io } = options;
  await assertNoRecordBlockingMarker({ ref, recordDirectory, io });
  const lockPath = join(recordDirectory, LOCK_FILENAME);
  const lockHandle = await _openExclusiveLockFile({ ref, lockPath, io });
  const lockLabel = _buildLockLabel(ref.collection);
  try {
    const [handleStats, pathStats] = await Promise.all([
      lockHandle.stat({ bigint: true }),
      io.lstat(lockPath, { bigint: true }),
    ]);
    const lockIdentity = assertPrivateRegularFileStats({
      stats: handleStats,
      label: `${lockLabel} handle`,
      expectedSize: 0n,
    });
    assertPrivateRegularFileStats({
      stats: pathStats,
      label: `${lockLabel} path`,
      expectedIdentity: lockIdentity,
      expectedSize: 0n,
    });
    return { lockPath, lockIdentity };
  } finally {
    await lockHandle.close().catch(() => {
      return undefined;
    });
  }
}

/** Verifies held lock identity before unlinking `.lock`. */
async function _releaseRecordLock(
  options: Readonly<HeldRecordContext>,
): Promise<void> {
  await assertHeldLockIntact(options);
  await options.io.unlink(options.lock.lockPath);
}

/** Handles locked-operation failure, writing blocking marker if ambiguous. */
async function _rethrowLockedOperationError(
  options: Readonly<
    HeldRecordContext & {
      ambiguous: AmbiguousPublicationState;
      error: unknown;
    }
  >,
): Promise<never> {
  const { ref, lock, ambiguous, io, error } = options;
  if (ambiguous.isAmbiguous) {
    const wasMarkerRecorded = await recordBlockingMarker({
      ref,
      directories: lock.directories,
      stage: ambiguous.stage,
      io,
    });
    if (wasMarkerRecorded) {
      await _releaseRecordLock({ ref, lock, io }).catch(() => {
        return undefined;
      });
    }
    throw new Error(
      `${buildRecordTitle(ref)} blocked during ${ambiguous.stage}. ${ref.remedy}`,
      { cause: error },
    );
  }
  await _releaseRecordLock({ ref, lock, io }).catch(() => {
    return undefined;
  });
  throw error;
}

/** Creates a `HeldRecordLock` handle tracking ambiguous publication state. */
function _createHeldRecordLock(
  options: Readonly<{
    directories: VerifiedRecordDirectories;
    lockPath: string;
    lockIdentity: FileIdentity;
    ambiguous: AmbiguousPublicationState;
  }>,
): HeldRecordLock {
  return {
    directories: options.directories,
    lockPath: options.lockPath,
    lockIdentity: options.lockIdentity,
    markAmbiguous: (stage) => {
      options.ambiguous.isAmbiguous = true;
      options.ambiguous.stage = stage;
    },
  };
}

/** Verifies lock state, executes `run`, and releases the record lock. */
async function _executeUnderHeldLock<TResult>(
  options: Readonly<
    HeldRecordContext & { run: (lock: HeldRecordLock) => Promise<TResult> }
  >,
): Promise<TResult> {
  const { ref, lock, io } = options;
  await assertHeldLockIntact({ ref, lock, io });
  await assertCleanRecordEntries({
    ref,
    recordDirectory: lock.directories.recordDirectory,
    allowLock: true,
    io,
  });
  const result = await options.run(lock);
  await _releaseRecordLock({ ref, lock, io });
  return result;
}

/**
 * Serializes one mutating operation under the exclusive per-record lock,
 * retaining `.publication-blocked` whenever an outcome becomes ambiguous.
 */
export async function withRecordLock<TResult>(
  options: Readonly<WithRecordLockOptions<TResult>>,
): Promise<TResult> {
  const { ref, io } = options;
  const directories = await assertRecordDirectoryChain(options);
  const { lockPath, lockIdentity } = await _acquireRecordLock({
    ref,
    recordDirectory: directories.recordDirectory,
    io,
  });
  const ambiguous: AmbiguousPublicationState = {
    isAmbiguous: false,
    stage: "publication",
  };
  const lock = _createHeldRecordLock({
    directories,
    lockPath,
    lockIdentity,
    ambiguous,
  });
  try {
    return await _executeUnderHeldLock({ ref, lock, io, run: options.run });
  } catch (error: unknown) {
    return _rethrowLockedOperationError({ ref, lock, ambiguous, io, error });
  }
}
