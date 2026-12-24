import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateRegularFileStats } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import type {
  EffectiveRecordIo,
  RecordCollection,
  RecordRef,
  VerifiedRecordDirectories,
} from "./privateRecords.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  BLOCKING_MARKER_VERSION,
  PRIVATE_FILE_MODE,
} from "./privateRecords.constants.ts";
import {
  assertRecordDirectoryChain,
  syncPrivateDirectory,
  writeAllFileBytes,
} from "./recordDirectoryHelpers.ts";
import {
  buildRecordDirectoryLabel,
  buildRecordFileLabel,
} from "./recordPrimitivesHelpers.ts";

type BlockingMarkerContext = {
  ref: RecordRef;
  directories: VerifiedRecordDirectories;
  io: EffectiveRecordIo;
};

/** Builds the label of a record's marker: "planning blocking marker". */
function _buildMarkerLabel(collection: RecordCollection): string {
  return buildRecordFileLabel({ collection, filePrefix: "blocking marker" });
}

/** Best-effort opens, verifies, writes, and syncs `.publication-blocked`. */
async function _writeBlockingMarkerFile(
  options: Readonly<{
    collection: RecordCollection;
    markerPath: string;
    payload: Buffer;
    io: EffectiveRecordIo;
  }>,
): Promise<boolean> {
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  try {
    handle = await options.io.open(
      options.markerPath,
      flags,
      PRIVATE_FILE_MODE,
    );
    assertPrivateRegularFileStats({
      stats: await handle.stat({ bigint: true }),
      label: _buildMarkerLabel(options.collection),
    });
    await writeAllFileBytes({
      collection: options.collection,
      fileHandle: handle,
      payload: options.payload,
    });
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {
        return undefined;
      });
    }
  }
}

/**
 * Encodes the JSON payload written into `.publication-blocked`.
 *
 * Every collection stores its record ID under `runId`, the key plans already
 * use on disk.
 */
function _buildBlockingMarkerPayload(
  options: Readonly<{ recordId: string; stage: string }>,
): Buffer {
  return Buffer.from(
    `${JSON.stringify({
      version: BLOCKING_MARKER_VERSION,
      runId: options.recordId,
      stage: options.stage,
      recordedAt: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
}

/** Verifies `directories` still match expected identities without throwing. */
async function _isRecordDirectoryChainIntact(
  options: Readonly<BlockingMarkerContext>,
): Promise<boolean> {
  try {
    await assertRecordDirectoryChain({
      ref: options.ref,
      expectedCollectionIdentity:
        options.directories.collectionDirectoryIdentity,
      expectedRecordIdentity: options.directories.recordDirectoryIdentity,
      io: options.io,
    });
    return true;
  } catch {
    return false;
  }
}

/** Syncs the record directory and confirms the marker is intact. */
async function _syncAndVerifyBlockingMarker(
  options: Readonly<BlockingMarkerContext & { markerPath: string }>,
): Promise<boolean> {
  try {
    await syncPrivateDirectory({
      directoryPath: options.directories.recordDirectory,
      expectedIdentity: options.directories.recordDirectoryIdentity,
      label: buildRecordDirectoryLabel(options.ref.collection),
      io: options.io,
    });
  } catch {
    return false;
  }
  if (!(await _isRecordDirectoryChainIntact(options))) {
    return false;
  }
  try {
    const markerStats = await options.io.lstat(options.markerPath, {
      bigint: true,
    });
    assertPrivateRegularFileStats({
      stats: markerStats,
      label: _buildMarkerLabel(options.ref.collection),
    });
    return true;
  } catch {
    return false;
  }
}

/** Verifies parent dir chain, writes, and fsyncs `.publication-blocked`. */
export async function recordBlockingMarker(
  options: Readonly<BlockingMarkerContext & { stage: string }>,
): Promise<boolean> {
  if (!(await _isRecordDirectoryChainIntact(options))) {
    return false;
  }
  const markerPath = join(
    options.directories.recordDirectory,
    BLOCKING_MARKER_FILENAME,
  );
  const wroteAndSynced = await _writeBlockingMarkerFile({
    collection: options.ref.collection,
    markerPath,
    payload: _buildBlockingMarkerPayload({
      recordId: options.ref.id,
      stage: options.stage,
    }),
    io: options.io,
  });
  if (!wroteAndSynced) {
    return false;
  }
  return _syncAndVerifyBlockingMarker({ ...options, markerPath });
}
