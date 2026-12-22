import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MAX_CHECKPOINT_BYTES } from "../../guards/checkpoint/checkpoint.types.ts";
import {
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { assertSafeParentChain } from "../../guards/checkpoint/fileCaptureHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import type { FreshFileResult } from "./citations.types.ts";
import { normalizeLines } from "./citationsParseHelpers.ts";

const _READ_CHUNK_BYTES = 65_536;
const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

type ReadHandleChunksOptions = {
  fileHandle: FileHandle;
  expectedSize: bigint;
  chunks: Buffer[];
  totalRead: number;
};

type VerifyReadOpenFileOptions = {
  scope: WorkspaceScope;
  segments: readonly string[];
  leafPath: string;
  beforeStats: BigIntStats;
  fileHandle: FileHandle;
};

type OpenAndDecodeCitedLeafOptions = {
  scope: WorkspaceScope;
  segments: readonly string[];
  leafPath: string;
  beforeStats: BigIntStats;
};

type ReadFreshSafeFileOptions = {
  scope: WorkspaceScope;
  relativePath: string;
  presentEligiblePaths: ReadonlySet<string>;
  nestedRepoChecker: NestedRepoChecker;
};

/** Options for loading fresh safe lines for every unique cited file path. */
export type LoadFreshCitedFilesOptions = {
  scope: WorkspaceScope;
  paths: readonly string[];
  presentEligiblePaths: ReadonlySet<string>;
  nestedRepoChecker: NestedRepoChecker;
};

/** Verifies two regular-file stat snapshots describe the same file. */
function _areRegularStatsMatching(
  beforeStats: BigIntStats,
  afterStats: BigIntStats,
): boolean {
  return (
    !afterStats.isSymbolicLink() &&
    afterStats.isFile() &&
    afterStats.nlink === 1n &&
    afterStats.dev === beforeStats.dev &&
    afterStats.ino === beforeStats.ino &&
    afterStats.size === beforeStats.size &&
    afterStats.mode === beforeStats.mode &&
    afterStats.mtimeNs === beforeStats.mtimeNs &&
    afterStats.ctimeNs === beforeStats.ctimeNs
  );
}

/** Reads an open regular file handle in bounded chunks up to `expectedSize`. */
async function _readHandleBoundedChunks(
  options: Readonly<ReadHandleChunksOptions>,
): Promise<Buffer> {
  const chunkBuffer = Buffer.allocUnsafe(_READ_CHUNK_BYTES);
  const { bytesRead } = await options.fileHandle.read(
    chunkBuffer,
    0,
    _READ_CHUNK_BYTES,
    null,
  );
  if (bytesRead === 0) {
    if (BigInt(options.totalRead) !== options.expectedSize) {
      throw new Error("File shrank concurrently during citation verification.");
    }
    return Buffer.concat(options.chunks, options.totalRead);
  }
  const nextTotal = options.totalRead + bytesRead;
  if (
    nextTotal > MAX_CHECKPOINT_BYTES ||
    BigInt(nextTotal) > options.expectedSize
  ) {
    throw new Error("File exceeded size limit during citation verification.");
  }
  options.chunks.push(chunkBuffer.subarray(0, bytesRead));
  return _readHandleBoundedChunks({ ...options, totalRead: nextTotal });
}

/** Reads and post-verifies an already opened `O_NOFOLLOW` file handle. */
async function _readAndVerifyOpenFile(
  options: Readonly<VerifyReadOpenFileOptions>,
): Promise<Buffer> {
  const { scope, segments, leafPath, beforeStats, fileHandle } = options;
  const openedStats = await fileHandle.stat({ bigint: true });
  if (!_areRegularStatsMatching(beforeStats, openedStats)) {
    throw new Error("Target file identity changed on open.");
  }
  const bytes = await _readHandleBoundedChunks({
    fileHandle,
    expectedSize: openedStats.size,
    chunks: [],
    totalRead: 0,
  });
  await assertSafeParentChain({
    workspace: scope,
    segments,
    lstatFunction: lstat,
  });
  const [afterHandleStats, afterPathStats] = await Promise.all([
    fileHandle.stat({ bigint: true }),
    lstat(leafPath, { bigint: true }),
  ]);
  if (
    !_areRegularStatsMatching(openedStats, afterHandleStats) ||
    !_areRegularStatsMatching(openedStats, afterPathStats)
  ) {
    throw new Error("Target file changed concurrently during citation read.");
  }
  return bytes;
}

/** Walks parent dirs safely, rejecting links, protected dirs, nested repos. */
async function _assertSafeParentDirectories(
  options: Readonly<{
    scope: WorkspaceScope;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const step = async (index: number, currentPath: string): Promise<void> => {
    const segment = options.parentSegments[index];
    if (segment === undefined) {
      return;
    }
    const nextPath = join(currentPath, segment);
    const stats = await lstat(nextPath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("Cited file parent is not a real directory.");
    }
    const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
    if (
      isProtectedWorkspacePathOrIdentity({
        workspace: options.scope,
        absolutePath: nextPath,
        identity,
      }) ||
      (await options.nestedRepoChecker.isNestedRepo(nextPath)) ||
      (await realpath(nextPath)) !== nextPath
    ) {
      throw new Error("Cited file parent resides in an ineligible location.");
    }
    return step(index + 1, nextPath);
  };
  await step(0, options.scope.cwd);
}

/** Inspects a cited leaf path before opening with `O_NOFOLLOW`. */
async function _inspectSafeCitedLeaf(
  options: Readonly<{ scope: WorkspaceScope; leafPath: string }>,
): Promise<BigIntStats | undefined> {
  const { scope, leafPath } = options;
  const beforeStats = await lstat(leafPath, { bigint: true });
  const identity: FileIdentity = { dev: beforeStats.dev, ino: beforeStats.ino };
  const isEligibleLeaf =
    !beforeStats.isSymbolicLink() &&
    beforeStats.isFile() &&
    beforeStats.nlink === 1n &&
    beforeStats.size <= BigInt(MAX_CHECKPOINT_BYTES) &&
    !isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: leafPath,
      identity,
    }) &&
    (await realpath(leafPath)) === leafPath;
  return isEligibleLeaf ? beforeStats : undefined;
}

/** Opens and decodes a verified leaf file into normalized UTF-8 lines. */
async function _openAndDecodeCitedLeaf(
  options: Readonly<OpenAndDecodeCitedLeafOptions>,
): Promise<string[]> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  const fileHandle = await open(options.leafPath, openFlags);
  try {
    const rawBytes = await _readAndVerifyOpenFile({
      ...options,
      fileHandle,
    });
    const decoded = _STRICT_UTF8_DECODER.decode(rawBytes);
    return normalizeLines({ rawText: decoded, dropTrailingEof: true });
  } finally {
    await fileHandle.close();
  }
}

/** Safely reads one live eligible file into normalized UTF-8 lines. */
async function _readFreshSafeFileLines(
  options: Readonly<ReadFreshSafeFileOptions>,
): Promise<FreshFileResult> {
  const { scope, relativePath, presentEligiblePaths, nestedRepoChecker } =
    options;
  if (
    !isSafePlanningRelativePath(relativePath) ||
    !presentEligiblePaths.has(relativePath)
  ) {
    return {
      ok: false,
      reason: `Citation ${relativePath} is not an eligible present workspace file.`,
    };
  }
  try {
    const segments = validateRelativePathSegments(relativePath);
    await _assertSafeParentDirectories({
      scope,
      parentSegments: segments.slice(0, -1),
      nestedRepoChecker,
    });
    const leafPath = join(scope.cwd, ...segments);
    const beforeStats = await _inspectSafeCitedLeaf({ scope, leafPath });
    if (beforeStats === undefined) {
      return {
        ok: false,
        reason: `Citation ${relativePath} is not an eligible single-link regular file.`,
      };
    }
    const lines = await _openAndDecodeCitedLeaf({
      scope,
      segments,
      leafPath,
      beforeStats,
    });
    return { ok: true, lines };
  } catch {
    return {
      ok: false,
      reason: `Citation ${relativePath} could not be safely read as UTF-8 text.`,
    };
  }
}

/** Loads fresh safe file lines sequentially for every unique cited path. */
export async function loadFreshCitedFiles(
  options: Readonly<LoadFreshCitedFilesOptions>,
): Promise<Map<string, FreshFileResult>> {
  const results = new Map<string, FreshFileResult>();
  for (const relativePath of options.paths) {
    const outcome = await _readFreshSafeFileLines({
      scope: options.scope,
      relativePath,
      presentEligiblePaths: options.presentEligiblePaths,
      nestedRepoChecker: options.nestedRepoChecker,
    });
    results.set(relativePath, outcome);
  }
  return results;
}
