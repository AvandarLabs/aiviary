import type { BigIntStats } from "node:fs";
import type { FileHandle, lstat } from "node:fs/promises";
import { z } from "zod";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import type { RetainedSpill, RetainSpillOptions } from "../shell.types.ts";
import {
  assertSourceStatsMatch,
  ensureValidatedSpillsDirectory,
  getValidatedSourceLocation,
  makeSpillIoFromOverrides,
  openValidatedSourceFile,
  validateSpillSourceSyntax,
} from "./spillPathHelpers.ts";
import type {
  EffectiveSpillIo,
  ValidatedSourceLocation,
} from "./spillPathHelpers.ts";
import {
  openExclusiveSpillDestination,
  streamSpillBytes,
} from "./spillStreamHelpers.ts";
import type { OpenedSpillDestination } from "./spillStreamHelpers.ts";

export { SPILL_FILENAME_PATTERN } from "./spillPathHelpers.ts";
export type {
  RetainedSpill,
  RetainSpillIo,
  RetainSpillOptions,
} from "../shell.types.ts";

const _RETAIN_SPILL_INPUT_SCHEMA = z.object({
  source: z.string().min(1),
  directory: z.string().min(1),
});

type VerifyPostStreamOptions = {
  sourceLocation: ValidatedSourceLocation;
  sourceHandle: FileHandle;
  openedStats: BigIntStats;
  destination: OpenedSpillDestination;
  lstatFunction: typeof lstat;
};

type CopyValidatedSpillOptions = {
  sourceLocation: ValidatedSourceLocation;
  sourceHandle: FileHandle;
  openedStats: BigIntStats;
  spillsDirectory: string;
  io: EffectiveSpillIo;
};

type AssertDestinationStatsOptions = {
  destinationStats: BigIntStats;
  expectedIdentity: FileIdentity;
  expectedSize: bigint;
  stageLabel: string;
};

/** Validates destination handle permissions, identity, and exact byte size. */
function _assertDestinationStatsValid(
  options: Readonly<AssertDestinationStatsOptions>,
): void {
  const { destinationStats, expectedIdentity, expectedSize, stageLabel } =
    options;
  const destinationModeBits = Number(destinationStats.mode & 0o7777n);
  if (
    destinationStats.isSymbolicLink() ||
    !destinationStats.isFile() ||
    destinationStats.nlink !== 1n ||
    destinationModeBits !== 0o600 ||
    !areIdentitiesEqual({
      left: { dev: destinationStats.dev, ino: destinationStats.ino },
      right: expectedIdentity,
    }) ||
    destinationStats.size !== expectedSize
  ) {
    throw new Error(
      `Retained spill size or identity mismatch (${stageLabel}).`,
    );
  }
}

/** Verifies temp dir, source identity, and destination size after streaming. */
async function _verifyPostStreamIdentity(
  options: Readonly<VerifyPostStreamOptions>,
): Promise<void> {
  const [
    tempDirectoryStats,
    afterHandleStats,
    afterPathStats,
    destinationStats,
  ] = await Promise.all([
    options.lstatFunction(options.sourceLocation.canonicalTempDirectory, {
      bigint: true,
    }),
    options.sourceHandle.stat({ bigint: true }),
    options.lstatFunction(options.sourceLocation.canonicalSourcePath, {
      bigint: true,
    }),
    options.destination.fileHandle.stat({ bigint: true }),
  ]);
  if (
    tempDirectoryStats.isSymbolicLink() ||
    !tempDirectoryStats.isDirectory() ||
    !areIdentitiesEqual({
      left: { dev: tempDirectoryStats.dev, ino: tempDirectoryStats.ino },
      right: options.sourceLocation.tempDirectoryIdentity,
    })
  ) {
    throw new Error("Launch temp directory identity drifted during copy.");
  }
  assertSourceStatsMatch({
    beforeStats: options.openedStats,
    afterStats: afterHandleStats,
    stageLabel: "handle",
  });
  assertSourceStatsMatch({
    beforeStats: options.openedStats,
    afterStats: afterPathStats,
    stageLabel: "path",
  });
  _assertDestinationStatsValid({
    destinationStats,
    expectedIdentity: options.destination.identity,
    expectedSize: options.openedStats.size,
    stageLabel: "before close",
  });
}

/** Best-effort removal of an uncommitted partial destination file. */
async function _cleanupUncommittedSpill(
  options: Readonly<{
    destinationPath: string;
    identity: FileIdentity;
    io: EffectiveSpillIo;
  }>,
): Promise<void> {
  try {
    const stats = await options.io.lstat(options.destinationPath, {
      bigint: true,
    });
    if (
      !stats.isSymbolicLink() &&
      stats.isFile() &&
      areIdentitiesEqual({
        left: { dev: stats.dev, ino: stats.ino },
        right: options.identity,
      })
    ) {
      await options.io.unlink(options.destinationPath);
    }
  } catch {
    // Best-effort cleanup after retention already failed.
  }
}

/** Closes the destination handle and verifies on-disk identity and size. */
async function _finalizeDestinationFile(
  options: Readonly<{
    destination: OpenedSpillDestination;
    expectedSize: bigint;
    lstatFunction: typeof lstat;
  }>,
): Promise<string> {
  await options.destination.fileHandle.close();
  const finalStats = await options.lstatFunction(
    options.destination.destinationPath,
    { bigint: true },
  );
  _assertDestinationStatsValid({
    destinationStats: finalStats,
    expectedIdentity: options.destination.identity,
    expectedSize: options.expectedSize,
    stageLabel: "after close",
  });
  return options.destination.destinationPath;
}

/** Closes and unlinks an uncommitted destination spill after a copy error. */
async function _abortDestinationCopy(
  options: Readonly<{
    openDestinationHandle: FileHandle | undefined;
    destination: OpenedSpillDestination;
    io: EffectiveSpillIo;
  }>,
): Promise<void> {
  if (options.openDestinationHandle !== undefined) {
    await options.openDestinationHandle.close().catch(() => {
      return undefined;
    });
  }
  await _cleanupUncommittedSpill({
    destinationPath: options.destination.destinationPath,
    identity: options.destination.identity,
    io: options.io,
  });
}

/** Copies a verified open spill source into an exclusive private file. */
async function _copyValidatedSourceToDestination(
  options: Readonly<CopyValidatedSpillOptions>,
): Promise<RetainedSpill> {
  const destination = await openExclusiveSpillDestination({
    spillsDirectory: options.spillsDirectory,
    io: options.io,
  });
  let openDestinationHandle: FileHandle | undefined = destination.fileHandle;
  try {
    const streamed = await streamSpillBytes({
      sourceHandle: options.sourceHandle,
      destinationHandle: destination.fileHandle,
      expectedSize: options.openedStats.size,
    });
    await _verifyPostStreamIdentity({
      sourceLocation: options.sourceLocation,
      sourceHandle: options.sourceHandle,
      openedStats: options.openedStats,
      destination,
      lstatFunction: options.io.lstat,
    });
    openDestinationHandle = undefined;
    const retainedPath = await _finalizeDestinationFile({
      destination,
      expectedSize: options.openedStats.size,
      lstatFunction: options.io.lstat,
    });
    return {
      path: retainedPath,
      identity: {
        dev: destination.identity.dev,
        ino: destination.identity.ino,
      },
      byteLength: streamed.byteLength,
      sha256: streamed.sha256,
    };
  } catch (error: unknown) {
    await _abortDestinationCopy({
      openDestinationHandle,
      destination,
      io: options.io,
    });
    throw error;
  }
}

/**
 * Copies a validated temporary pi bash spill file into durable private run
 * storage and returns its path, `(dev, ino)` identity, byte length, and
 * streaming SHA-256 digest.
 *
 * Called by `createShell` when finalizing a bash result that spilled output.
 */
export async function retainSpill(
  options: Readonly<RetainSpillOptions>,
): Promise<RetainedSpill> {
  const parsedOptions = _RETAIN_SPILL_INPUT_SCHEMA.safeParse(options);
  if (!parsedOptions.success) {
    throw new Error("Spill retention requires valid source and directory.");
  }
  // Validate source syntax, open no-follow, then stream into 0600 storage.
  const io = makeSpillIoFromOverrides(options.io);
  const { sourceDirectory, fileName } = validateSpillSourceSyntax(
    parsedOptions.data.source,
  );
  const sourceLocation = await getValidatedSourceLocation({
    workspace: options.workspace,
    sourceDirectory,
    fileName,
    lstatFunction: io.lstat,
  });
  const { sourceHandle, openedStats } = await openValidatedSourceFile({
    canonicalSourcePath: sourceLocation.canonicalSourcePath,
    io,
  });
  try {
    const spillsDirectory = await ensureValidatedSpillsDirectory({
      workspace: options.workspace,
      runDirectory: parsedOptions.data.directory,
      io,
    });
    return await _copyValidatedSourceToDestination({
      sourceLocation,
      sourceHandle,
      openedStats,
      spillsDirectory,
      io,
    });
  } finally {
    await sourceHandle.close();
  }
}
