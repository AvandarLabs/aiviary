import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  assertPrivateRegularFileStats,
  generateStorageHexId,
} from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { readBoundedPrivateFile } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { EffectivePlanStoreIo, HeldPlanLock } from "./store.types.ts";
import { PRIVATE_FILE_MODE } from "./store.constants.ts";
import { writeAllFileBytes } from "./storeDirectoryHelpers.ts";
import { assertHeldLockIntact } from "./storeLockHelpers.ts";

const TEMP_OPEN_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

type TempFileContext = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  io: EffectivePlanStoreIo;
};

type TempFileWriteOptions = TempFileContext & {
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
};

type OpenTempFileOptions = TempFileWriteOptions & {
  handle: FileHandle;
  tempPath: string;
  identity: FileIdentity;
};

type TempFileCleanupOptions = TempFileContext & {
  handle?: FileHandle;
  tempPath: string;
  wasCreated: boolean;
  identity?: FileIdentity;
};

/** Rechecks the staged inode and exact intended bytes after pre-link waits. */
export async function assertStagedPlanTempFile(
  options: Readonly<
    TempFileWriteOptions & { tempPath: string; identity: FileIdentity }
  >,
): Promise<void> {
  const { rawBytes } = await readBoundedPrivateFile({
    filePath: options.tempPath,
    label: `planning ${options.filePrefix} temp`,
    expectedIdentity: options.identity,
    maxBytes: options.maxBytes,
    io: options.io,
  });
  if (!rawBytes.equals(options.payload)) {
    throw new Error(
      `Planning ${options.filePrefix} temp bytes changed before publication.`,
    );
  }
}

/** Checks an inode while its temporary and published names both exist. */
function _assertPublishedTempLink(
  options: Readonly<{ stats: BigIntStats; identity: FileIdentity }>,
): void {
  const { stats, identity } = options;
  if (
    !stats.isFile() ||
    stats.nlink !== 2n ||
    stats.dev !== identity.dev ||
    stats.ino !== identity.ino
  ) {
    throw new Error(
      "Planning temp or published file identity changed before cleanup.",
    );
  }
}

/** Removes a published temp only while both names retain the linked inode. */
export async function unlinkPublishedPlanTempFile(
  options: Readonly<
    TempFileContext & {
      tempPath: string;
      targetPath: string;
      identity: FileIdentity;
    }
  >,
): Promise<void> {
  await assertHeldLockIntact(options);
  const [tempStats, targetStats] = await Promise.all([
    options.io.lstat(options.tempPath, { bigint: true }),
    options.io.lstat(options.targetPath, { bigint: true }),
  ]);
  _assertPublishedTempLink({ stats: tempStats, identity: options.identity });
  _assertPublishedTempLink({ stats: targetStats, identity: options.identity });
  await options.io.unlink(options.tempPath);
}

/** Closes a failed temp and removes only its verified original inode. */
export async function cleanupFailedPlanTempFile(
  options: Readonly<TempFileCleanupOptions>,
): Promise<void> {
  await options.handle?.close().catch(() => {
    return undefined;
  });
  if (!options.wasCreated) {
    return;
  }
  try {
    await assertHeldLockIntact(options);
    if (options.identity === undefined) {
      throw new Error("Planning temp identity was not captured.");
    }
    assertPrivateRegularFileStats({
      stats: await options.io.lstat(options.tempPath, { bigint: true }),
      label: "planning temp cleanup",
      expectedIdentity: options.identity,
    });
    await options.io.unlink(options.tempPath);
  } catch {
    options.lock.markAmbiguous("temp-cleanup");
  }
}

/** Verifies both handle and named leaf still match the original temp. */
async function _verifyTempStats(
  options: Readonly<OpenTempFileOptions & { expectedSize: bigint }>,
): Promise<void> {
  const [handleStats, pathStats] = await Promise.all([
    options.handle.stat({ bigint: true }),
    options.io.lstat(options.tempPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: handleStats,
    label: `planning ${options.filePrefix} temp handle`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  assertPrivateRegularFileStats({
    stats: pathStats,
    label: `planning ${options.filePrefix} temp path`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
}

/** Checks the empty temp and held directory before writing payload bytes. */
async function _writeSyncAndVerifyTempHandle(
  options: Readonly<OpenTempFileOptions>,
): Promise<void> {
  await _verifyTempStats({ ...options, expectedSize: 0n });
  await assertHeldLockIntact(options);
  await writeAllFileBytes({
    fileHandle: options.handle,
    payload: options.payload,
  });
  await options.handle.sync();
  await _verifyTempStats({
    ...options,
    expectedSize: BigInt(options.payload.byteLength),
  });
}

/** Owns the opened handle and captured identity through every failure. */
async function _writeAndCloseTempFile(
  options: Readonly<TempFileWriteOptions & { tempPath: string }>,
): Promise<{ tempPath: string; identity: FileIdentity }> {
  let handle: FileHandle | undefined;
  let wasCreated = false;
  let identity: FileIdentity | undefined;
  try {
    await assertHeldLockIntact(options);
    handle = await options.io.open(
      options.tempPath,
      TEMP_OPEN_FLAGS,
      PRIVATE_FILE_MODE,
    );
    wasCreated = true;
    identity = assertPrivateRegularFileStats({
      stats: await handle.stat({ bigint: true }),
      label: `planning ${options.filePrefix} temp file`,
      expectedSize: 0n,
    });
    await _writeSyncAndVerifyTempHandle({
      ...options,
      handle,
      tempPath: options.tempPath,
      identity,
    });
    const handleToClose = handle;
    handle = undefined;
    await handleToClose.close();
    return { tempPath: options.tempPath, identity };
  } catch (error: unknown) {
    await cleanupFailedPlanTempFile({
      ...options,
      handle,
      tempPath: options.tempPath,
      wasCreated,
      identity,
    });
    throw error;
  }
}

/** Writes and syncs an exclusive temp bound to the held run directory. */
export async function writeSyncedPlanTempFile(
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
  return _writeAndCloseTempFile({ ...options, tempPath });
}
