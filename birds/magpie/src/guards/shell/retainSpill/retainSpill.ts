import type { BigIntStats } from "node:fs";
import type { FileHandle, lstat } from "node:fs/promises";
import { z } from "zod";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import type { RetainSpillOptions } from "../shell.types.ts";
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
export type { RetainSpillIo, RetainSpillOptions } from "../shell.types.ts";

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
  const destinationModeBits = Number(destinationStats.mode & 0o777n);
  if (
    destinationStats.isSymbolicLink() ||
    !destinationStats.isFile() ||
    (destinationModeBits & 0o077) !== 0 ||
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

/** Copies a verified open spill source into an exclusive private file. */
async function _copyValidatedSourceToDestination(
  options: Readonly<CopyValidatedSpillOptions>,
): Promise<string> {
  const destination = await openExclusiveSpillDestination({
    spillsDirectory: options.spillsDirectory,
    io: options.io,
  });
  let openDestinationHandle: FileHandle | undefined = destination.fileHandle;
  try {
    await streamSpillBytes({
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
    return await _finalizeDestinationFile({
      destination,
      expectedSize: options.openedStats.size,
      lstatFunction: options.io.lstat,
    });
  } catch (error: unknown) {
    if (openDestinationHandle !== undefined) {
      await openDestinationHandle.close().catch(() => {
        return undefined;
      });
    }
    await _cleanupUncommittedSpill({
      destinationPath: destination.destinationPath,
      identity: destination.identity,
      io: options.io,
    });
    throw error;
  }
}

/**
 * Copies a validated temporary pi bash spill file into durable private run
 * storage and returns the retained file path.
 *
 * Called by `createShell` when finalizing a bash result that spilled output.
 */
export async function retainSpill(
  options: Readonly<RetainSpillOptions>,
): Promise<string> {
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
