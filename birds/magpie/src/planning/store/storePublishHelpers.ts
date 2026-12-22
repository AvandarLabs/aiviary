import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  assertPrivateRegularFileStats,
  generateStorageHexId,
} from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type {
  EffectivePlanStoreIo,
  HeldPlanLock,
  PublishExclusivePlanFileOptions,
} from "./store.types.ts";
import {
  MAX_PROGRESS_BYTES,
  PRIVATE_FILE_MODE,
  PROGRESS_FILENAME,
} from "./storeConstants.ts";
import {
  syncPrivateDirectory,
  writeAllFileBytes,
} from "./storeDirectoryHelpers.ts";
import { assertHeldLockIntact } from "./storeLockHelpers.ts";

type TempFileWriteOptions = {
  lock: HeldPlanLock;
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
  io: EffectivePlanStoreIo;
};

type SubmitExclusiveLinkOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  tempPath: string;
  targetPath: string;
  filePrefix: string;
  beforeLink?: () => Promise<void> | void;
  signal?: AbortSignal;
  io: EffectivePlanStoreIo;
};

/** Closes an open temp handle and unlinks it, marking ambiguous on failure. */
async function _cleanupFailedTempFile(
  options: Readonly<{
    handle: FileHandle | undefined;
    tempPath: string;
    wasCreated: boolean;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  if (options.handle !== undefined) {
    await options.handle.close().catch(() => {
      return undefined;
    });
  }
  if (!options.wasCreated) {
    return;
  }
  try {
    await options.io.unlink(options.tempPath);
  } catch {
    options.lock.markAmbiguous("temp-cleanup");
  }
}

/** Verifies synced temp handle and path stats match identity and length. */
async function _verifySyncedTempStats(
  options: Readonly<{
    handle: FileHandle;
    tempPath: string;
    filePrefix: string;
    identity: FileIdentity;
    expectedSize: bigint;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const [afterHandleStats, afterPathStats] = await Promise.all([
    options.handle.stat({ bigint: true }),
    options.io.lstat(options.tempPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: afterHandleStats,
    label: `planning ${options.filePrefix} temp handle`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  assertPrivateRegularFileStats({
    stats: afterPathStats,
    label: `planning ${options.filePrefix} temp path`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
}

/** Writes all bytes to an open temp handle, syncs it, and checks stats. */
async function _writeSyncAndVerifyTempHandle(
  options: Readonly<{
    handle: FileHandle;
    tempPath: string;
    filePrefix: string;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<FileIdentity> {
  const identity = assertPrivateRegularFileStats({
    stats: await options.handle.stat({ bigint: true }),
    label: `planning ${options.filePrefix} temp file`,
    expectedSize: 0n,
  });
  await writeAllFileBytes({
    fileHandle: options.handle,
    payload: options.payload,
  });
  await options.handle.sync();
  await _verifySyncedTempStats({
    handle: options.handle,
    tempPath: options.tempPath,
    filePrefix: options.filePrefix,
    identity,
    expectedSize: BigInt(options.payload.byteLength),
    io: options.io,
  });
  return identity;
}

/** Writes, verifies, syncs, and closes an exclusive same-dir temp file. */
async function _writeSyncedTempFile(
  options: Readonly<TempFileWriteOptions>,
): Promise<{ tempPath: string; identity: FileIdentity }> {
  if (options.payload.byteLength > options.maxBytes) {
    throw new Error(
      `Planning ${options.filePrefix} exceeds ${options.maxBytes} byte cap.`,
    );
  }
  const tempPath = join(
    options.lock.directories.runDirectory,
    `.${options.filePrefix}-${generateStorageHexId()}.tmp`,
  );
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  let wasCreated = false;
  try {
    handle = await options.io.open(tempPath, openFlags, PRIVATE_FILE_MODE);
    wasCreated = true;
    const identity = await _writeSyncAndVerifyTempHandle({
      handle,
      tempPath,
      filePrefix: options.filePrefix,
      payload: options.payload,
      io: options.io,
    });
    const toClose = handle;
    handle = undefined;
    await toClose.close();
    return { tempPath, identity };
  } catch (error: unknown) {
    await _cleanupFailedTempFile({
      handle,
      tempPath,
      wasCreated,
      lock: options.lock,
      io: options.io,
    });
    throw error;
  }
}

/** Syncs `runDirectory`, verifies published path stats, and hashes bytes. */
async function _syncAndVerifyPublishedFile(
  options: Readonly<{
    runDirectory: string;
    runDirectoryIdentity: FileIdentity;
    targetPath: string;
    label: string;
    identity: FileIdentity;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  await syncPrivateDirectory({
    directoryPath: options.runDirectory,
    expectedIdentity: options.runDirectoryIdentity,
    label: "plan run directory",
    io: options.io,
  });
  const publishedStats = await options.io.lstat(options.targetPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: publishedStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: BigInt(options.payload.byteLength),
  });
  return {
    identity: options.identity,
    sha256: createHash("sha256").update(options.payload).digest("hex"),
  };
}

/** Runs pre-publish checks and cleans up the temp file cleanly on failure. */
async function _assertReadyBeforePublish(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    tempPath: string;
    beforePublish?: () => Promise<void> | void;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await options.beforePublish?.();
    await assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
  } catch (error: unknown) {
    await _cleanupFailedTempFile({
      handle: undefined,
      tempPath: options.tempPath,
      wasCreated: true,
      lock: options.lock,
      io: options.io,
    });
    throw error;
  }
}

/** Atomically replaces `progress.json` via synced temp, rename, and sync. */
export async function replaceProgressAtomically(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await _writeSyncedTempFile({
    lock: options.lock,
    filePrefix: "progress",
    payload: options.payload,
    maxBytes: MAX_PROGRESS_BYTES,
    io: options.io,
  });
  await _assertReadyBeforePublish({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    tempPath,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    PROGRESS_FILENAME,
  );
  options.lock.markAmbiguous("progress-publish");
  await options.io.rename(tempPath, targetPath);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: "planning progress",
    identity,
    payload: options.payload,
    io: options.io,
  });
}

/**
 * Runs pre-link validations, samples `signal` synchronously inside temp-file
 * cleanup protection, and submits the exclusive `link()` commit point.
 */
async function _validateAndSubmitExclusiveLink(
  options: Readonly<SubmitExclusiveLinkOptions>,
): Promise<void> {
  let linkPromise: Promise<void>;
  let submitted = false;
  try {
    await options.beforeLink?.();
    await assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
    if (options.signal?.aborted) {
      throw new Error(
        `Planning ${options.filePrefix} cancelled before publication.`,
        { cause: options.signal.reason },
      );
    }
    options.lock.markAmbiguous(`${options.filePrefix}-publish`);
    submitted = true;
    linkPromise = options.io.link(options.tempPath, options.targetPath);
  } catch (error: unknown) {
    if (!submitted) {
      await _cleanupFailedTempFile({
        handle: undefined,
        tempPath: options.tempPath,
        wasCreated: true,
        lock: options.lock,
        io: options.io,
      });
    }
    throw error;
  }
  await linkPromise;
}

/**
 * Publishes an immutable private file (`draft.json` or `decision.json`)
 * exclusively under the held lock via synced temp file, `link`, `unlink`, and
 * directory sync without ever overwriting an existing target.
 *
 * The synchronous `link()` submission after final lock validation is the
 * publication commit point: cancellations sampled before it clean up the temp
 * file without creating the target or blocking marker.
 */
export async function publishExclusivePlanFile(
  options: Readonly<PublishExclusivePlanFileOptions>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await _writeSyncedTempFile({
    lock: options.lock,
    filePrefix: options.filePrefix,
    payload: options.payload,
    maxBytes: options.maxBytes,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    options.fileName,
  );
  await _validateAndSubmitExclusiveLink({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    tempPath,
    targetPath,
    filePrefix: options.filePrefix,
    beforeLink: options.beforeLink,
    signal: options.signal,
    io: options.io,
  });
  await options.io.unlink(tempPath);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: `planning ${options.filePrefix}`,
    identity,
    payload: options.payload,
    io: options.io,
  });
}
