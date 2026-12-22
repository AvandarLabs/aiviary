import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateRegularFileStats } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type {
  EffectivePlanStoreIo,
  HeldPlanLock,
  VerifiedPlanDirectories,
  WithPlanRunLockOptions,
} from "./store.types.ts";
import { recordBlockingMarker } from "./storeBlockingMarkerHelpers.ts";
import {
  LOCK_FILENAME,
  NEW_RUN_REMEDY,
  PRIVATE_FILE_MODE,
} from "./storeConstants.ts";
import {
  assertCleanRunDirectoryEntries,
  assertNoBlockingMarker,
  assertPlanDirectoryChain,
} from "./storeDirectoryHelpers.ts";

type AmbiguousPublicationState = {
  isAmbiguous: boolean;
  stage: string;
};

type LockedOperationErrorOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  ambiguous: AmbiguousPublicationState;
  io: EffectivePlanStoreIo;
  error: unknown;
};

/** Verifies `.lock` and the parent directory chain match held identities. */
export async function assertHeldLockIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: options.lock.directories.runDirectoryIdentity,
    io: options.io,
  });
  const lockStats = await options.io.lstat(options.lock.lockPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: lockStats,
    label: "planning run lock",
    expectedIdentity: options.lock.lockIdentity,
    expectedSize: 0n,
  });
}

/** Opens `.lock` exclusively with `O_CREAT | O_EXCL | O_NOFOLLOW`. */
async function _openExclusiveLockFile(
  options: Readonly<{
    lockPath: string;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<FileHandle> {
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
      throw new Error(
        `Planning run ${options.runId} is locked by another writer or stale lock. ${NEW_RUN_REMEDY}`,
        { cause: error },
      );
    }
    throw new Error("Failed to acquire exclusive planning run lock.", {
      cause: error,
    });
  }
}

/** Acquires and verifies the exclusive `.lock` file without stealing locks. */
async function _acquireRunLock(
  options: Readonly<{
    runId: string;
    directories: VerifiedPlanDirectories;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ lockPath: string; lockIdentity: FileIdentity }> {
  await assertNoBlockingMarker({
    runDirectory: options.directories.runDirectory,
    runId: options.runId,
    io: options.io,
  });
  const lockPath = join(options.directories.runDirectory, LOCK_FILENAME);
  const lockHandle = await _openExclusiveLockFile({
    lockPath,
    runId: options.runId,
    io: options.io,
  });
  try {
    const [handleStats, pathStats] = await Promise.all([
      lockHandle.stat({ bigint: true }),
      options.io.lstat(lockPath, { bigint: true }),
    ]);
    const lockIdentity = assertPrivateRegularFileStats({
      stats: handleStats,
      label: "planning run lock handle",
      expectedSize: 0n,
    });
    assertPrivateRegularFileStats({
      stats: pathStats,
      label: "planning run lock path",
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
async function _releaseRunLock(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await assertHeldLockIntact(options);
  await options.io.unlink(options.lock.lockPath);
}

/** Handles locked-operation failure, writing blocking marker if ambiguous. */
async function _handleLockedOperationError(
  options: Readonly<LockedOperationErrorOptions>,
): Promise<never> {
  const { scope, runId, lock, ambiguous, io, error } = options;
  if (ambiguous.isAmbiguous) {
    const markerRecorded = await recordBlockingMarker({
      scope,
      directories: lock.directories,
      runId,
      stage: ambiguous.stage,
      io,
    });
    if (markerRecorded) {
      await _releaseRunLock({ scope, runId, lock, io }).catch(() => {
        return undefined;
      });
    }
    throw new Error(
      `Planning run ${runId} blocked during ${ambiguous.stage}. ${NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
  await _releaseRunLock({ scope, runId, lock, io }).catch(() => {
    return undefined;
  });
  throw error;
}

/** Creates a `HeldPlanLock` handle tracking ambiguous publication state. */
function _createHeldPlanLock(
  options: Readonly<{
    directories: VerifiedPlanDirectories;
    lockPath: string;
    lockIdentity: FileIdentity;
    ambiguous: AmbiguousPublicationState;
  }>,
): HeldPlanLock {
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

/** Verifies lock state, executes `operation`, and releases the run lock. */
async function _executeUnderHeldLock<TResult>(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
    operation: (lock: HeldPlanLock) => Promise<TResult>;
  }>,
): Promise<TResult> {
  await assertHeldLockIntact({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    io: options.io,
  });
  await assertCleanRunDirectoryEntries({
    runDirectory: options.lock.directories.runDirectory,
    runId: options.runId,
    allowLock: true,
    io: options.io,
  });
  const result = await options.operation(options.lock);
  await _releaseRunLock({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    io: options.io,
  });
  return result;
}

/**
 * Serializes one mutating planning operation under the exclusive per-run lock,
 * retaining `.publication-blocked` whenever an outcome becomes ambiguous.
 */
export async function withPlanRunLock<TResult>(
  options: Readonly<WithPlanRunLockOptions<TResult>>,
): Promise<TResult> {
  const directories = await assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  const { lockPath, lockIdentity } = await _acquireRunLock({
    runId: options.runId,
    directories,
    io: options.io,
  });
  const ambiguous: AmbiguousPublicationState = {
    isAmbiguous: false,
    stage: "publication",
  };
  const lock = _createHeldPlanLock({
    directories,
    lockPath,
    lockIdentity,
    ambiguous,
  });
  try {
    return await _executeUnderHeldLock({
      scope: options.scope,
      runId: options.runId,
      lock,
      io: options.io,
      operation: options.operation,
    });
  } catch (error: unknown) {
    return _handleLockedOperationError({
      scope: options.scope,
      runId: options.runId,
      lock,
      ambiguous,
      io: options.io,
      error,
    });
  }
}
