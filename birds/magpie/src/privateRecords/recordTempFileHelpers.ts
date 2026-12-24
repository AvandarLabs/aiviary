import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  assertPrivateRegularFileStats,
  generateStorageHexId,
} from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { readBoundedPrivateFile } from "../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type { FileIdentity } from "../guards/safety/safety.types.ts";
import type {
  HeldRecordContext,
  RecordCollection,
} from "./privateRecords.types.ts";
import {
  PRIVATE_FILE_MODE,
  RECORD_WORDING,
} from "./privateRecords.constants.ts";
import { writeAllFileBytes } from "./recordDirectoryHelpers.ts";
import { assertHeldLockIntact } from "./recordLockHelpers.ts";
import {
  buildRecordFileLabel,
  capitalizeLabel,
} from "./recordPrimitivesHelpers.ts";

const TEMP_OPEN_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

/** Options for staging one bounded payload beside its target file. */
export type TempFileWriteOptions = HeldRecordContext & {
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
};

type OpenTempFileOptions = TempFileWriteOptions & {
  handle: FileHandle;
  tempPath: string;
  identity: FileIdentity;
};

type TempFileCleanupOptions = HeldRecordContext & {
  handle?: FileHandle;
  tempPath: string;
  wasCreated: boolean;
  identity?: FileIdentity;
};

/** Builds the label of a staged file: "planning draft temp". */
function _buildTempLabel(
  options: Readonly<Pick<TempFileWriteOptions, "ref" | "filePrefix">>,
): string {
  const fileLabel = buildRecordFileLabel({
    collection: options.ref.collection,
    filePrefix: options.filePrefix,
  });
  return `${fileLabel} temp`;
}

/** Rechecks the staged inode and exact intended bytes after pre-link waits. */
export async function assertStagedRecordTempFile(
  options: Readonly<
    TempFileWriteOptions & { tempPath: string; identity: FileIdentity }
  >,
): Promise<void> {
  const { rawBytes } = await readBoundedPrivateFile({
    filePath: options.tempPath,
    label: _buildTempLabel(options),
    expectedIdentity: options.identity,
    maxBytes: options.maxBytes,
    io: options.io,
  });
  if (!rawBytes.equals(options.payload)) {
    throw new Error(
      `${capitalizeLabel(_buildTempLabel(options))} bytes changed before publication.`,
    );
  }
}

/** Checks an inode while its temporary and published names both exist. */
function _assertPublishedTempLink(
  options: Readonly<{
    collection: RecordCollection;
    stats: BigIntStats;
    identity: FileIdentity;
  }>,
): void {
  const { collection, stats, identity } = options;
  if (
    !stats.isFile() ||
    stats.nlink !== 2n ||
    stats.dev !== identity.dev ||
    stats.ino !== identity.ino
  ) {
    throw new Error(
      `${capitalizeLabel(RECORD_WORDING[collection].workflow)} temp or published file identity changed before cleanup.`,
    );
  }
}

/** Removes a published temp only while both names retain the linked inode. */
export async function unlinkPublishedRecordTempFile(
  options: Readonly<
    HeldRecordContext & {
      tempPath: string;
      targetPath: string;
      identity: FileIdentity;
    }
  >,
): Promise<void> {
  const { identity } = options;
  const { collection } = options.ref;
  await assertHeldLockIntact(options);
  const [tempStats, targetStats] = await Promise.all([
    options.io.lstat(options.tempPath, { bigint: true }),
    options.io.lstat(options.targetPath, { bigint: true }),
  ]);
  _assertPublishedTempLink({ collection, stats: tempStats, identity });
  _assertPublishedTempLink({ collection, stats: targetStats, identity });
  await options.io.unlink(options.tempPath);
}

/** Closes a failed temp and removes only its verified original inode. */
export async function cleanupFailedRecordTempFile(
  options: Readonly<TempFileCleanupOptions>,
): Promise<void> {
  await options.handle?.close().catch(() => {
    return undefined;
  });
  if (!options.wasCreated) {
    return;
  }
  const { workflow } = RECORD_WORDING[options.ref.collection];
  try {
    await assertHeldLockIntact(options);
    if (options.identity === undefined) {
      throw new Error(
        `${capitalizeLabel(workflow)} temp identity was not captured.`,
      );
    }
    assertPrivateRegularFileStats({
      stats: await options.io.lstat(options.tempPath, { bigint: true }),
      label: `${workflow} temp cleanup`,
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
  const tempLabel = _buildTempLabel(options);
  const [handleStats, pathStats] = await Promise.all([
    options.handle.stat({ bigint: true }),
    options.io.lstat(options.tempPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: handleStats,
    label: `${tempLabel} handle`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  assertPrivateRegularFileStats({
    stats: pathStats,
    label: `${tempLabel} path`,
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
    collection: options.ref.collection,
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
      label: `${_buildTempLabel(options)} file`,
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
    await cleanupFailedRecordTempFile({
      ...options,
      handle,
      tempPath: options.tempPath,
      wasCreated,
      identity,
    });
    throw error;
  }
}

/** Writes and syncs an exclusive temp bound to the held record directory. */
export async function writeSyncedRecordTempFile(
  options: Readonly<TempFileWriteOptions>,
): Promise<{ tempPath: string; identity: FileIdentity }> {
  if (options.payload.byteLength > options.maxBytes) {
    const fileLabel = buildRecordFileLabel({
      collection: options.ref.collection,
      filePrefix: options.filePrefix,
    });
    throw new Error(
      `${capitalizeLabel(fileLabel)} exceeds ${options.maxBytes} byte cap.`,
    );
  }
  const tempPath = join(
    options.lock.directories.recordDirectory,
    `.${options.filePrefix}-${generateStorageHexId()}.tmp`,
  );
  return _writeAndCloseTempFile({ ...options, tempPath });
}
