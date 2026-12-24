import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { ReadOperations } from "@earendil-works/pi-coding-agent";
import { MAX_CHECKPOINT_BYTES } from "../../guards/checkpoint/checkpoint.types.ts";
import { detectSupportedImageMimeTypeFromBuffer } from "./detectSupportedImageMimeTypeFromBuffer.ts";

const _IMAGE_TYPE_SNIFF_BYTES = 4_100;
const _READ_CHUNK_BYTES = 65_536;

/** Bound `ReadOperations` adapter paired with serialized handle close. */
export type PinnedReadOperationsBundle = {
  operations: ReadOperations;
  closeHandle: () => Promise<void>;
};

/** Wraps handle I/O so `closeHandle` waits for any active read to settle. */
function _createSerializedHandleController(fileHandle: FileHandle): {
  runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
  closeHandle: () => Promise<void>;
} {
  let isClosed = false;
  let activeIo: Promise<unknown> | undefined;
  return {
    runIo: async <TResult>(
      operation: () => Promise<TResult>,
    ): Promise<TResult> => {
      if (isClosed) {
        throw new Error("Operation aborted");
      }
      const work = operation();
      activeIo = work;
      try {
        return await work;
      } finally {
        if (activeIo === work) {
          activeIo = undefined;
        }
      }
    },
    closeHandle: async (): Promise<void> => {
      isClosed = true;
      if (activeIo !== undefined) {
        await activeIo.catch(() => {
          return undefined;
        });
      }
      await fileHandle.close();
    },
  };
}

/** Reads positional chunks from `fileHandle` up to `expectedSize`. */
async function _readHandleBufferToLimit(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
    chunks: Buffer[];
    position: number;
  }>,
): Promise<Buffer> {
  const { fileHandle, expectedSize, runIo, assertLive, chunks, position } =
    options;
  assertLive();
  if (position >= expectedSize) {
    return Buffer.concat(chunks, position);
  }
  const bytesToRead = Math.min(_READ_CHUNK_BYTES, expectedSize - position);
  const chunkBuffer = Buffer.allocUnsafe(bytesToRead);
  const { bytesRead } = await runIo(() => {
    return fileHandle.read(chunkBuffer, 0, bytesToRead, position);
  });
  assertLive();
  if (bytesRead === 0) {
    return Buffer.concat(chunks, position);
  }
  const nextPosition = position + bytesRead;
  if (nextPosition > MAX_CHECKPOINT_BYTES || nextPosition > expectedSize) {
    throw new Error("Blocked planning read: file exceeded size bound.");
  }
  chunks.push(chunkBuffer.subarray(0, bytesRead));
  return _readHandleBufferToLimit({ ...options, position: nextPosition });
}

/** Builds a post-read `fstat` verifier for one opened regular file handle. */
function _createHandleIntactVerifier(
  options: Readonly<{
    fileHandle: FileHandle;
    openedStats: BigIntStats;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
  }>,
): () => Promise<void> {
  const { fileHandle, openedStats, runIo, assertLive } = options;
  return async (): Promise<void> => {
    assertLive();
    const afterStats = await runIo(() => {
      return fileHandle.stat({ bigint: true });
    });
    assertLive();
    const intact =
      !afterStats.isSymbolicLink() &&
      afterStats.isFile() &&
      afterStats.nlink <= 1n &&
      afterStats.dev === openedStats.dev &&
      afterStats.ino === openedStats.ino;
    if (!intact) {
      throw new Error(
        "Blocked planning read: verified file handle changed during read.",
      );
    }
  };
}

/** Sniffs image MIME type from offset `0` of one already opened handle. */
async function _sniffHandleImageMimeType(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
  }>,
): Promise<string | undefined> {
  const { fileHandle, expectedSize, runIo, assertLive } = options;
  assertLive();
  if (expectedSize === 0) {
    return undefined;
  }
  const sniffLength = Math.min(_IMAGE_TYPE_SNIFF_BYTES, expectedSize);
  const sniffBuffer = Buffer.allocUnsafe(sniffLength);
  const { bytesRead } = await runIo(() => {
    return fileHandle.read(sniffBuffer, 0, sniffLength, 0);
  });
  assertLive();
  return detectSupportedImageMimeTypeFromBuffer(
    sniffBuffer.subarray(0, bytesRead),
  );
}

/** Streams positional chunks from a verified open `FileHandle`. */
async function* _createPinnedReadChunkStream(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    streamSignal: AbortSignal | undefined;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
    assertHandleIntact: () => Promise<void>;
  }>,
): AsyncGenerator<Uint8Array> {
  const { fileHandle, expectedSize, streamSignal, runIo, assertLive } = options;
  let position = 0;
  while (position < expectedSize) {
    if (streamSignal?.aborted) {
      throw new Error("Operation aborted");
    }
    assertLive();
    const bytesToRead = Math.min(_READ_CHUNK_BYTES, expectedSize - position);
    const chunkBuffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await runIo(() => {
      return fileHandle.read(chunkBuffer, 0, bytesToRead, position);
    });
    if (streamSignal?.aborted) {
      throw new Error("Operation aborted");
    }
    assertLive();
    if (bytesRead === 0) {
      break;
    }
    position += bytesRead;
    yield chunkBuffer.subarray(0, bytesRead);
  }
  await options.assertHandleIntact();
}

/** Reads the full verified handle into a buffer and rechecks handle stats. */
async function _readPinnedHandleFile(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
    assertHandleIntact: () => Promise<void>;
  }>,
): Promise<Buffer> {
  const buffer = await _readHandleBufferToLimit({
    fileHandle: options.fileHandle,
    expectedSize: options.expectedSize,
    runIo: options.runIo,
    assertLive: options.assertLive,
    chunks: [],
    position: 0,
  });
  await options.assertHandleIntact();
  return buffer;
}

/** Builds `ReadOperations` bound exclusively to one verified `FileHandle`. */
export function createPinnedReadOperations(
  options: Readonly<{
    fileHandle: FileHandle;
    openedStats: BigIntStats;
    assertLive: () => void;
  }>,
): PinnedReadOperationsBundle {
  const { fileHandle, openedStats, assertLive } = options;
  const expectedSize = Number(openedStats.size);
  const { runIo, closeHandle } = _createSerializedHandleController(fileHandle);
  const assertHandleIntact = _createHandleIntactVerifier({
    fileHandle,
    openedStats,
    runIo,
    assertLive,
  });
  const shared = { fileHandle, expectedSize, runIo, assertLive };
  const operations: ReadOperations = {
    access: async () => {
      assertLive();
    },
    detectImageMimeType: async () => {
      return (await _sniffHandleImageMimeType(shared)) ?? null;
    },
    readFile: () => {
      return _readPinnedHandleFile({ ...shared, assertHandleIntact });
    },
    createReadStream: (_absolutePath, streamOptions) => {
      return _createPinnedReadChunkStream({
        ...shared,
        streamSignal: streamOptions.signal,
        assertHandleIntact,
      });
    },
  };
  return { operations, closeHandle };
}
