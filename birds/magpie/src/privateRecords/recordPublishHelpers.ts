import { createHash } from "node:crypto";
import { assertPrivateRegularFileStats } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import type { FileIdentity } from "../guards/safety/safety.types.ts";
import type {
  PublishExclusiveRecordFileOptions,
  PublishedRecordFile,
  WriteRecordFileOptions,
} from "./privateRecords.types.ts";
import { syncPrivateDirectory } from "./recordDirectoryHelpers.ts";
import { assertHeldLockIntact } from "./recordLockHelpers.ts";
import {
  buildRecordDirectoryLabel,
  buildRecordFileLabel,
  buildRecordFilePath,
  buildRecordFilePrefix,
  capitalizeLabel,
} from "./recordPrimitivesHelpers.ts";
import {
  assertStagedRecordTempFile,
  cleanupFailedRecordTempFile,
  unlinkPublishedRecordTempFile,
  writeSyncedRecordTempFile,
  type TempFileWriteOptions,
} from "./recordTempFileHelpers.ts";

type StagedPublication = PublishExclusiveRecordFileOptions &
  TempFileWriteOptions & {
    targetPath: string;
    tempPath: string;
    identity: FileIdentity;
  };

/** Resolves the target and defaults, then stages the payload beside it. */
async function _stageRecordFile(
  options: Readonly<PublishExclusiveRecordFileOptions>,
): Promise<StagedPublication> {
  const targetPath = buildRecordFilePath({
    collection: options.ref.collection,
    recordDirectory: options.lock.directories.recordDirectory,
    fileName: options.fileName,
  });
  const writeOptions = {
    ...options,
    filePrefix: options.filePrefix ?? buildRecordFilePrefix(options.fileName),
    maxBytes: options.maxBytes ?? options.payload.byteLength,
  };
  const { tempPath, identity } = await writeSyncedRecordTempFile(writeOptions);
  return { ...writeOptions, targetPath, tempPath, identity };
}

/** Syncs the record directory, verifies published stats, and hashes bytes. */
async function _syncAndVerifyPublishedFile(
  publication: Readonly<StagedPublication>,
): Promise<PublishedRecordFile> {
  const { ref, lock, io, identity, payload } = publication;
  await syncPrivateDirectory({
    directoryPath: lock.directories.recordDirectory,
    expectedIdentity: lock.directories.recordDirectoryIdentity,
    label: buildRecordDirectoryLabel(ref.collection),
    io,
  });
  const publishedStats = await io.lstat(publication.targetPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: publishedStats,
    label: buildRecordFileLabel({
      collection: ref.collection,
      filePrefix: publication.filePrefix,
    }),
    expectedIdentity: identity,
    expectedSize: BigInt(payload.byteLength),
  });
  return {
    identity,
    sha256: createHash("sha256").update(payload).digest("hex"),
  };
}

/** Rechecks the held lock and cleans up the temp file cleanly on failure. */
async function _assertReadyBeforeReplace(
  publication: Readonly<StagedPublication>,
): Promise<void> {
  try {
    await assertHeldLockIntact(publication);
  } catch (error: unknown) {
    await cleanupFailedRecordTempFile({ ...publication, wasCreated: true });
    throw error;
  }
}

/** Atomically replaces one record file via synced temp, rename, and sync. */
export async function replaceRecordFile(
  options: Readonly<WriteRecordFileOptions>,
): Promise<PublishedRecordFile> {
  const publication = await _stageRecordFile(options);
  await _assertReadyBeforeReplace(publication);
  publication.lock.markAmbiguous(`${publication.filePrefix}-publish`);
  await publication.io.rename(publication.tempPath, publication.targetPath);
  return _syncAndVerifyPublishedFile(publication);
}

/**
 * Runs pre-link validations, samples `signal` synchronously inside temp-file
 * cleanup protection, and submits the exclusive `link()` commit point.
 */
async function _validateAndSubmitExclusiveLink(
  publication: Readonly<StagedPublication>,
): Promise<void> {
  let linkPromise: Promise<void>;
  let submitted = false;
  try {
    await publication.beforeLink?.();
    await assertStagedRecordTempFile(publication);
    await assertHeldLockIntact(publication);
    if (publication.signal?.aborted) {
      const fileLabel = buildRecordFileLabel({
        collection: publication.ref.collection,
        filePrefix: publication.filePrefix,
      });
      throw new Error(
        `${capitalizeLabel(fileLabel)} cancelled before publication.`,
        { cause: publication.signal.reason },
      );
    }
    publication.lock.markAmbiguous(`${publication.filePrefix}-publish`);
    submitted = true;
    linkPromise = publication.io.link(
      publication.tempPath,
      publication.targetPath,
    );
  } catch (error: unknown) {
    if (!submitted) {
      await cleanupFailedRecordTempFile({ ...publication, wasCreated: true });
    }
    throw error;
  }
  await linkPromise;
}

/**
 * Publishes one immutable record file exclusively under the held lock via
 * synced temp file, `link`, `unlink`, and directory sync without ever
 * overwriting an existing target.
 *
 * The synchronous `link()` submission after final lock validation is the
 * publication commit point: cancellations sampled before it clean up the temp
 * file without creating the target or blocking marker.
 */
export async function publishExclusiveRecordFile(
  options: Readonly<PublishExclusiveRecordFileOptions>,
): Promise<PublishedRecordFile> {
  const publication = await _stageRecordFile(options);
  await _validateAndSubmitExclusiveLink(publication);
  await unlinkPublishedRecordTempFile(publication);
  return _syncAndVerifyPublishedFile(publication);
}
