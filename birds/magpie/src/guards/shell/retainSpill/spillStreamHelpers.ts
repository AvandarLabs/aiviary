import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getErrnoCodeFromError } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import type { EffectiveSpillIo } from "./spillPathHelpers.ts";

const _SPILL_STREAM_CHUNK_BYTES = 65_536;
const _PRIVATE_FILE_MODE = 0o600;
const _MAX_COLLISION_ATTEMPTS = 8;
const _SAFE_SPILL_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/** Exclusive destination handle and identity created under `<run>/spills/`. */
export type OpenedSpillDestination = {
  destinationPath: string;
  fileHandle: FileHandle;
  identity: FileIdentity;
};

/** Exact byte count and SHA-256 hex captured while streaming one spill. */
export type StreamedSpillDigest = {
  byteLength: bigint;
  sha256: string;
};

/** Options for bounded streaming from an open spill source to destination. */
export type StreamSpillBytesOptions = {
  sourceHandle: FileHandle;
  destinationHandle: FileHandle;
  expectedSize: bigint;
};

type CreateSpillSinkOptions = {
  destinationHandle: FileHandle;
  expectedSize: bigint;
  onBytesRead: (chunkLength: bigint) => bigint;
  onChunkWritten: (chunk: Buffer, writtenLength: bigint) => void;
  onActiveWrite: (pendingWrite: Promise<void>) => void;
};

type WriteSpillChunkOptions = {
  stream: Writable;
  chunk: Buffer;
  destinationHandle: FileHandle;
  onChunkWritten: (chunk: Buffer, writtenLength: bigint) => void;
  callback: (error?: Error | null) => void;
};

type SpillStreamPair = {
  readStream: Readable;
  sinkStream: Writable;
  getByteCounts: () => { totalBytesRead: bigint; totalBytesWritten: bigint };
  getSha256: () => string;
  waitForInFlightOperations: () => Promise<void>;
};

/** Verifies an opened exclusive destination handle has safe 0600 mode. */
async function _verifyOpenedDestinationHandle(
  options: Readonly<{ destinationPath: string; fileHandle: FileHandle }>,
): Promise<OpenedSpillDestination> {
  try {
    const stats = await options.fileHandle.stat({ bigint: true });
    const permissionBits = Number(stats.mode & 0o777n);
    if (!stats.isFile() || (permissionBits & 0o077) !== 0) {
      throw new Error("Unsafe retained spill file permissions.");
    }
    return {
      destinationPath: options.destinationPath,
      fileHandle: options.fileHandle,
      identity: { dev: stats.dev, ino: stats.ino },
    };
  } catch (error: unknown) {
    await options.fileHandle.close();
    throw error;
  }
}

/**
 * Opens an exclusive `0600` spill file without following symlinks.
 *
 * Called by `retainSpill` before streaming spill bytes.
 */
export async function openExclusiveSpillDestination(
  options: Readonly<{
    spillsDirectory: string;
    io: EffectiveSpillIo;
    remainingAttempts?: number;
  }>,
): Promise<OpenedSpillDestination> {
  const {
    spillsDirectory,
    io,
    remainingAttempts = _MAX_COLLISION_ATTEMPTS,
  } = options;
  if (remainingAttempts <= 0) {
    throw new Error("Failed to create unique spill file after collisions.");
  }
  const spillId = io.generateId();
  if (!_SAFE_SPILL_ID_PATTERN.test(spillId)) {
    throw new Error("Invalid retained spill identifier.");
  }
  const destinationPath = join(spillsDirectory, `bash-${spillId}.log`);
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let fileHandle: FileHandle;
  try {
    fileHandle = await io.open(destinationPath, openFlags, _PRIVATE_FILE_MODE);
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      return openExclusiveSpillDestination({
        spillsDirectory,
        io,
        remainingAttempts: remainingAttempts - 1,
      });
    }
    throw new Error("Failed to create exclusive retained spill file.", {
      cause: error,
    });
  }
  return _verifyOpenedDestinationHandle({ destinationPath, fileHandle });
}

/** Confirms a 0-byte spill source yields immediate EOF with no extra data. */
async function _verifyZeroByteSource(sourceHandle: FileHandle): Promise<void> {
  const probeBuffer = Buffer.allocUnsafe(1);
  const probeResult = await sourceHandle.read(probeBuffer, 0, 1, null);
  if (probeResult.bytesRead !== 0) {
    throw new Error("Spill source grew concurrently during zero-byte read.");
  }
}

/** Writes every byte of `chunk` to `destinationHandle` without short drops. */
async function _writeAllChunkBytes(
  options: Readonly<{
    destinationHandle: FileHandle;
    chunk: Buffer;
    offset?: number;
  }>,
): Promise<bigint> {
  const { destinationHandle, chunk, offset = 0 } = options;
  if (offset >= chunk.length) {
    return BigInt(offset);
  }
  const { bytesWritten } = await destinationHandle.write(
    chunk,
    offset,
    chunk.length - offset,
  );
  if (bytesWritten <= 0) {
    throw new Error("Short zero-byte write while retaining shell spill.");
  }
  return _writeAllChunkBytes({
    destinationHandle,
    chunk,
    offset: offset + bytesWritten,
  });
}

/** Reads one bounded chunk from `sourceHandle` and pushes it into `stream`. */
function _readNextChunkIntoStream(
  options: Readonly<{
    stream: Readable;
    sourceHandle: FileHandle;
    onFinished: () => void;
  }>,
): Promise<void> {
  const chunkBuffer = Buffer.allocUnsafe(_SPILL_STREAM_CHUNK_BYTES);
  return options.sourceHandle
    .read(chunkBuffer, 0, _SPILL_STREAM_CHUNK_BYTES, null)
    .then(
      ({ bytesRead }) => {
        options.onFinished();
        if (options.stream.destroyed) {
          return;
        }
        options.stream.push(
          bytesRead === 0 ? null : chunkBuffer.subarray(0, bytesRead),
        );
      },
      (readError: unknown) => {
        options.onFinished();
        if (options.stream.destroyed) {
          return;
        }
        options.stream.destroy(
          readError instanceof Error
            ? readError
            : new Error("Failed reading shell spill source."),
        );
      },
    );
}

/** Builds an on-demand bounded Readable over an open spill FileHandle. */
function _createBoundedReadStream(
  options: Readonly<{
    sourceHandle: FileHandle;
    onActiveRead: (pendingRead: Promise<void>) => void;
  }>,
): Readable {
  let isReading = false;
  return new Readable({
    read() {
      if (isReading) {
        return;
      }
      isReading = true;
      options.onActiveRead(
        _readNextChunkIntoStream({
          stream: this,
          sourceHandle: options.sourceHandle,
          onFinished: () => {
            isReading = false;
          },
        }),
      );
    },
  });
}

/** Writes one chunk to `destinationHandle` and settles `callback`. */
function _writeChunkToSpillSink(
  options: Readonly<WriteSpillChunkOptions>,
): Promise<void> {
  return _writeAllChunkBytes({
    destinationHandle: options.destinationHandle,
    chunk: options.chunk,
  }).then(
    (writtenBytes) => {
      options.onChunkWritten(options.chunk, writtenBytes);
      if (!options.stream.destroyed) {
        options.callback();
      }
    },
    (writeError: unknown) => {
      if (!options.stream.destroyed) {
        options.callback(
          writeError instanceof Error
            ? writeError
            : new Error("Failed writing retained shell spill."),
        );
      }
    },
  );
}

/** Builds a bounded Writable sink copying chunks to `destinationHandle`. */
function _createSpillSinkStream(
  options: Readonly<CreateSpillSinkOptions>,
): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const totalBytesRead = options.onBytesRead(BigInt(chunk.length));
      if (totalBytesRead > options.expectedSize) {
        callback(new Error("Spill source grew concurrently during copy."));
        return;
      }
      options.onActiveWrite(
        _writeChunkToSpillSink({
          stream: this,
          chunk,
          destinationHandle: options.destinationHandle,
          onChunkWritten: options.onChunkWritten,
          callback,
        }),
      );
    },
  });
}

/** Builds paired bounded read and write streams with in-flight tracking. */
function _createSpillStreamPair(
  options: Readonly<StreamSpillBytesOptions>,
): SpillStreamPair {
  let totalBytesRead = 0n;
  let totalBytesWritten = 0n;
  let activeRead: Promise<void> | undefined;
  let activeWrite: Promise<void> | undefined;
  const hasher = createHash("sha256");
  const readStream = _createBoundedReadStream({
    sourceHandle: options.sourceHandle,
    onActiveRead: (pendingRead) => {
      activeRead = pendingRead;
    },
  });
  const sinkStream = _createSpillSinkStream({
    destinationHandle: options.destinationHandle,
    expectedSize: options.expectedSize,
    onBytesRead: (chunkLength) => {
      totalBytesRead += chunkLength;
      return totalBytesRead;
    },
    onChunkWritten: (chunk, writtenLength) => {
      hasher.update(chunk);
      totalBytesWritten += writtenLength;
    },
    onActiveWrite: (pendingWrite) => {
      activeWrite = pendingWrite;
    },
  });
  return {
    readStream,
    sinkStream,
    getByteCounts: () => {
      return { totalBytesRead, totalBytesWritten };
    },
    getSha256: () => {
      return hasher.digest("hex");
    },
    waitForInFlightOperations: async () => {
      await Promise.allSettled([activeRead, activeWrite]);
    },
  };
}

/**
 * Streams raw bytes from source to destination, verifies exact byte counts,
 * and returns the streamed byte length and SHA-256 hex digest.
 *
 * Called by `retainSpill` during private spill copying.
 */
export async function streamSpillBytes(
  options: Readonly<StreamSpillBytesOptions>,
): Promise<StreamedSpillDigest> {
  if (options.expectedSize === 0n) {
    await _verifyZeroByteSource(options.sourceHandle);
    return {
      byteLength: 0n,
      sha256: createHash("sha256").digest("hex"),
    };
  }
  const streamPair = _createSpillStreamPair(options);
  try {
    await pipeline(streamPair.readStream, streamPair.sinkStream);
  } finally {
    await streamPair.waitForInFlightOperations();
  }
  const { totalBytesRead, totalBytesWritten } = streamPair.getByteCounts();
  if (
    totalBytesRead !== options.expectedSize ||
    totalBytesWritten !== options.expectedSize
  ) {
    throw new Error("Incomplete byte copy while retaining shell spill.");
  }
  return {
    byteLength: totalBytesWritten,
    sha256: streamPair.getSha256(),
  };
}
