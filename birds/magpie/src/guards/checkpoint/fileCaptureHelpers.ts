import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Workspace } from "../safety/safety.types.ts";
import type {
  CapturedRegularFileResult,
  CheckpointDelta,
  InspectRegularFileOptions,
  WorkspaceSnapshot,
} from "./checkpoint.types.ts";
import { validateRelativePathSegments } from "./enumerateHelpers.ts";

const _STREAM_CHUNK_BYTES = 65_536;

type StreamFileOptions = {
  sourceHandle: FileHandle;
  expectedSize: number;
  remainingBytes: number;
  destinationHandle: FileHandle | undefined;
};

type CreateSinkOptions = {
  expectedSize: number;
  remainingBytes: number;
  destinationHandle: FileHandle | undefined;
  sha256Hash: Hash;
  onBytesRead: (chunkLength: number) => void;
  getTotalRead: () => number;
};

type VerifyPostReadOptions = {
  workspace: Readonly<Workspace>;
  segments: readonly string[];
  absolutePath: string;
  openedStats: BigIntStats;
  expectedSize: number;
  sourceHandle: FileHandle;
  destinationHandle: FileHandle | undefined;
  lstatFunction: typeof lstat;
};

type ReadOpenHandleOptions = {
  workspace: Readonly<Workspace>;
  segments: readonly string[];
  absolutePath: string;
  beforeStats: BigIntStats;
  remainingBytes: number;
  sourceHandle: FileHandle;
  destinationHandle: FileHandle | undefined;
  lstatFunction: typeof lstat;
};

/** Formats POSIX permission and special bits as a 4-digit octal string. */
function _modeToOctalString(mode: bigint): string {
  return Number(mode & 0o7777n)
    .toString(8)
    .padStart(4, "0");
}

/** Verifies every parent segment of `segments` is a real non-symlink dir. */
export async function assertSafeParentChain(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    segments: readonly string[];
    lstatFunction: typeof lstat;
  }>,
): Promise<void> {
  let currentPath = options.workspace.cwd;
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const parentStats = await options.lstatFunction(currentPath, {
      bigint: true,
    });
    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      throw new Error(
        "Refused unsafe or symlinked parent directory during file capture.",
      );
    }
  }
}

/** Verifies two `BigIntStats` snapshots belong to the same unchanged file. */
function _assertRegularFileStatsMatch(
  beforeStats: BigIntStats,
  afterStats: BigIntStats,
  stageLabel: string,
): void {
  if (
    afterStats.isSymbolicLink() ||
    !afterStats.isFile() ||
    afterStats.nlink !== 1n ||
    afterStats.dev !== beforeStats.dev ||
    afterStats.ino !== beforeStats.ino ||
    afterStats.size !== beforeStats.size ||
    afterStats.mode !== beforeStats.mode ||
    afterStats.mtimeNs !== beforeStats.mtimeNs ||
    afterStats.ctimeNs !== beforeStats.ctimeNs
  ) {
    throw new Error(
      `File identity or metadata changed concurrently (${stageLabel}).`,
    );
  }
}

/** Verifies a 0-byte handle returns immediate EOF without unread bytes. */
async function _verifyZeroByteRead(
  sourceHandle: FileHandle,
): Promise<{ bytesRead: number; sha256: string }> {
  const probeBuffer = Buffer.allocUnsafe(1);
  const probeResult = await sourceHandle.read(probeBuffer, 0, 1, null);
  if (probeResult.bytesRead !== 0) {
    throw new Error("File grew unexpectedly during zero-byte capture read.");
  }
  const digest = createHash("sha256").digest("hex");
  return { bytesRead: 0, sha256: digest };
}

/** Yields bounded byte chunks sequentially from an open `FileHandle`. */
async function* _readHandleChunks(
  sourceHandle: FileHandle,
): AsyncGenerator<Buffer> {
  while (true) {
    const chunkBuffer = Buffer.allocUnsafe(_STREAM_CHUNK_BYTES);
    const { bytesRead } = await sourceHandle.read(
      chunkBuffer,
      0,
      _STREAM_CHUNK_BYTES,
      null,
    );
    if (bytesRead === 0) {
      return;
    }
    yield chunkBuffer.subarray(0, bytesRead);
  }
}

/** Writes all bytes of `chunk` to `destinationHandle`, looping short writes. */
async function _writeAllBytes(
  destinationHandle: FileHandle,
  chunk: Buffer,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await destinationHandle.write(
      chunk,
      offset,
      chunk.length - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short zero-byte write while saving checkpoint blob.");
    }
    offset += bytesWritten;
  }
}

/** Builds a bounded Writable sink that hashes and optionally copies chunks. */
function _createCaptureSinkStream(
  options: Readonly<CreateSinkOptions>,
): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      options.onBytesRead(chunk.length);
      const totalRead = options.getTotalRead();
      if (totalRead > options.remainingBytes) {
        callback(
          new Error("Workspace exceeded checkpoint byte limit during read."),
        );
        return;
      }
      if (totalRead > options.expectedSize) {
        callback(new Error("File grew concurrently during checkpoint read."));
        return;
      }
      options.sha256Hash.update(chunk);
      if (options.destinationHandle === undefined) {
        callback();
        return;
      }
      _writeAllBytes(options.destinationHandle, chunk).then(
        () => {
          callback();
        },
        (writeError: unknown) => {
          callback(
            writeError instanceof Error
              ? writeError
              : new Error("Failed writing checkpoint blob."),
          );
        },
      );
    },
  });
}

/** Streams file bytes via `pipeline`, hashing and optionally copying blobs. */
async function _streamFileWithDigest(
  options: Readonly<StreamFileOptions>,
): Promise<{ bytesRead: number; sha256: string }> {
  if (options.expectedSize === 0) {
    return _verifyZeroByteRead(options.sourceHandle);
  }
  const sha256Hash = createHash("sha256");
  let totalRead = 0;
  const readStream = Readable.from(_readHandleChunks(options.sourceHandle));
  const sinkStream = _createCaptureSinkStream({
    expectedSize: options.expectedSize,
    remainingBytes: options.remainingBytes,
    destinationHandle: options.destinationHandle,
    sha256Hash,
    onBytesRead: (chunkLength) => {
      totalRead += chunkLength;
    },
    getTotalRead: () => {
      return totalRead;
    },
  });
  await pipeline(readStream, sinkStream);
  if (totalRead !== options.expectedSize) {
    throw new Error("Incomplete file read during checkpoint capture.");
  }
  return { bytesRead: totalRead, sha256: sha256Hash.digest("hex") };
}

/** Verifies source and optional blob handle stats after streaming finishes. */
async function _verifyPostReadIntegrity(
  options: Readonly<VerifyPostReadOptions>,
): Promise<void> {
  await assertSafeParentChain({
    workspace: options.workspace,
    segments: options.segments,
    lstatFunction: options.lstatFunction,
  });
  const [afterHandleStats, afterPathStats] = await Promise.all([
    options.sourceHandle.stat({ bigint: true }),
    options.lstatFunction(options.absolutePath, { bigint: true }),
  ]);
  _assertRegularFileStatsMatch(
    options.openedStats,
    afterHandleStats,
    "handle after read",
  );
  _assertRegularFileStatsMatch(
    options.openedStats,
    afterPathStats,
    "path after read",
  );
  if (options.destinationHandle !== undefined) {
    const destinationStats = await options.destinationHandle.stat({
      bigint: true,
    });
    if (
      !destinationStats.isFile() ||
      destinationStats.size !== BigInt(options.expectedSize)
    ) {
      throw new Error("Checkpoint blob size mismatch after copy.");
    }
  }
}

/** Reads, hashes, and post-verifies an already opened regular file handle. */
async function _readAndVerifyOpenHandle(
  options: Readonly<ReadOpenHandleOptions>,
): Promise<CapturedRegularFileResult> {
  const openedStats = await options.sourceHandle.stat({ bigint: true });
  _assertRegularFileStatsMatch(
    options.beforeStats,
    openedStats,
    "opened handle",
  );
  const expectedSize = Number(openedStats.size);
  if (expectedSize > options.remainingBytes) {
    throw new Error("Workspace exceeds checkpoint byte limit.");
  }
  const streamResult = await _streamFileWithDigest({
    sourceHandle: options.sourceHandle,
    expectedSize,
    remainingBytes: options.remainingBytes,
    destinationHandle: options.destinationHandle,
  });
  await _verifyPostReadIntegrity({
    workspace: options.workspace,
    segments: options.segments,
    absolutePath: options.absolutePath,
    openedStats,
    expectedSize,
    sourceHandle: options.sourceHandle,
    destinationHandle: options.destinationHandle,
    lstatFunction: options.lstatFunction,
  });
  return {
    mode: _modeToOctalString(openedStats.mode),
    size: streamResult.bytesRead,
    sha256: streamResult.sha256,
  };
}

/**
 * Safely opens one regular workspace file with `O_NOFOLLOW` and `O_NONBLOCK`,
 * verifies before and after identity, size, mode, and read completeness, and
 * hashes (and optionally copies) its bytes within `remainingBytes`.
 */
export async function inspectRegularFileAndHash(
  options: Readonly<InspectRegularFileOptions>,
): Promise<CapturedRegularFileResult> {
  const lstatFunction = options.io?.lstat ?? lstat;
  const openFunction = options.io?.open ?? open;
  const segments = validateRelativePathSegments(options.relativePath);
  await assertSafeParentChain({
    workspace: options.workspace,
    segments,
    lstatFunction,
  });
  const absolutePath = join(options.workspace.cwd, ...segments);
  const beforeStats = await lstatFunction(absolutePath, { bigint: true });
  if (
    beforeStats.isSymbolicLink() ||
    !beforeStats.isFile() ||
    beforeStats.nlink !== 1n
  ) {
    throw new Error("Target is not an unlinked regular file.");
  }
  if (beforeStats.size > BigInt(options.remainingBytes)) {
    throw new Error("Workspace exceeds checkpoint byte limit.");
  }
  const sourceHandle = await openFunction(
    absolutePath,
    fsConstants.O_RDONLY |
      fsConstants.O_NOFOLLOW |
      (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    return await _readAndVerifyOpenHandle({
      workspace: options.workspace,
      segments,
      absolutePath,
      beforeStats,
      remainingBytes: options.remainingBytes,
      sourceHandle,
      destinationHandle: options.destinationHandle,
      lstatFunction,
    });
  } finally {
    await sourceHandle.close();
  }
}

/**
 * Compares two snapshots by file presence, POSIX mode, size, and SHA-256
 * digest, ignoring timestamps, and returns `"unknown"` if any retained path
 * became incomparable.
 */
export function compareSnapshots(
  previousSnapshot: Readonly<WorkspaceSnapshot>,
  currentSnapshot: Readonly<WorkspaceSnapshot>,
): CheckpointDelta | "unknown" {
  if (
    previousSnapshot.incomparablePaths.size > 0 ||
    currentSnapshot.incomparablePaths.size > 0
  ) {
    return "unknown";
  }
  let added = 0;
  let changed = 0;
  let deleted = 0;

  currentSnapshot.presentFiles.forEach((currentRecord, relativePath) => {
    const previousRecord = previousSnapshot.presentFiles.get(relativePath);
    if (previousRecord === undefined) {
      added += 1;
      return;
    }
    if (
      previousRecord.mode !== currentRecord.mode ||
      previousRecord.size !== currentRecord.size ||
      previousRecord.sha256 !== currentRecord.sha256
    ) {
      changed += 1;
    }
  });

  previousSnapshot.presentFiles.forEach((_previousRecord, relativePath) => {
    if (!currentSnapshot.presentFiles.has(relativePath)) {
      deleted += 1;
    }
  });

  return { added, changed, deleted };
}
