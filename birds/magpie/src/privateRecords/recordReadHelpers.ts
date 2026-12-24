import { readBoundedPrivateFile } from "../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type { FileIdentity } from "../guards/safety/safety.types.ts";
import type {
  EffectiveRecordIo,
  PublishedRecordFile,
  RecordCollection,
  RecordDirectoryChainOptions,
  RecordRef,
  VerifiedRecordDirectories,
} from "./privateRecords.types.ts";
import {
  assertNoRecordBlockingMarker,
  assertRecordDirectoryChain,
} from "./recordDirectoryHelpers.ts";
import {
  buildRecordFileLabel,
  buildRecordFilePath,
  buildRecordFilePrefix,
} from "./recordPrimitivesHelpers.ts";

/** Bytes, identity, and SHA-256 of one verified private record file. */
export type RecordFileRead = PublishedRecordFile & { bytes: Buffer };

type ReadVerifiedRecordFileOptions = {
  collection: RecordCollection;
  recordDirectory: string;
  fileName: string;
  maxBytes: number;
  expectedIdentity?: Readonly<FileIdentity>;
  io: EffectiveRecordIo;
};

/**
 * Reads one bounded `0600` file through an `O_NOFOLLOW` handle inside a
 * record directory whose chain the caller has already verified.
 */
export async function readVerifiedRecordFile(
  options: Readonly<ReadVerifiedRecordFileOptions>,
): Promise<RecordFileRead> {
  const { rawBytes, identity, sha256 } = await readBoundedPrivateFile({
    filePath: buildRecordFilePath(options),
    label: buildRecordFileLabel({
      collection: options.collection,
      filePrefix: buildRecordFilePrefix(options.fileName),
    }),
    maxBytes: options.maxBytes,
    expectedIdentity: options.expectedIdentity,
    io: options.io,
  });
  return { bytes: rawBytes, identity, sha256 };
}

/** Verifies the directory chain and refuses a blocked record. */
async function _assertReadableRecord(
  options: Readonly<RecordDirectoryChainOptions>,
): Promise<VerifiedRecordDirectories> {
  const directories = await assertRecordDirectoryChain(options);
  await assertNoRecordBlockingMarker({
    ref: options.ref,
    recordDirectory: directories.recordDirectory,
    io: options.io,
  });
  return directories;
}

/**
 * Reads one bounded record file, verifying the directory chain and the absent
 * blocking marker before and after.
 *
 * Works inside and outside the record lock, so it does not refuse a held one.
 */
export async function readRecordFile(
  options: Readonly<{
    ref: RecordRef;
    fileName: string;
    maxBytes: number;
    io: EffectiveRecordIo;
  }>,
): Promise<RecordFileRead> {
  const { ref, io } = options;
  const directories = await _assertReadableRecord({ ref, io });
  const fileRead = await readVerifiedRecordFile({
    collection: ref.collection,
    recordDirectory: directories.recordDirectory,
    fileName: options.fileName,
    maxBytes: options.maxBytes,
    io,
  });
  await _assertReadableRecord({
    ref,
    expectedCollectionIdentity: directories.collectionDirectoryIdentity,
    expectedRecordIdentity: directories.recordDirectoryIdentity,
    io,
  });
  return fileRead;
}
