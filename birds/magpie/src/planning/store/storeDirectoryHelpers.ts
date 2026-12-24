import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
} from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { assertOwnedBirdHome } from "../sharedHelpers/birdHomeHelpers.ts";
import {
  createFileIdentityFromDecimalIdentity,
  type DecimalFileIdentity,
} from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PlanDirectoryChainOptions,
  VerifiedPlanDirectories,
} from "./store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  DRAFT_FILENAME,
  LOCK_FILENAME,
  NEW_RUN_REMEDY,
  PRIVATE_DIR_MODE,
  PROGRESS_FILENAME,
} from "./store.constants.ts";
import { assertValidPlanRunId } from "./storePrimitivesHelpers.ts";
import { PlanRunLockedError } from "./storeLockError.ts";

/** Recursively writes every byte of `payload`, rejecting short writes. */
export async function writeAllFileBytes(
  options: Readonly<{
    fileHandle: FileHandle;
    payload: Buffer;
    offset?: number;
  }>,
): Promise<void> {
  const { fileHandle, payload, offset = 0 } = options;
  const remaining = payload.byteLength - offset;
  if (remaining <= 0) {
    return;
  }
  const { bytesWritten } = await fileHandle.write(payload, offset, remaining);
  if (
    !Number.isInteger(bytesWritten) ||
    bytesWritten <= 0 ||
    bytesWritten > remaining
  ) {
    throw new Error("Short or invalid write while writing planning file.");
  }
  return writeAllFileBytes({
    fileHandle,
    payload,
    offset: offset + bytesWritten,
  });
}

/** Validates `<birdHome>/plans/<runId>` as private `0700` real directories. */
export async function assertPlanDirectoryChain(
  options: Readonly<PlanDirectoryChainOptions>,
): Promise<VerifiedPlanDirectories> {
  const runId = assertValidPlanRunId(options.runId);
  const birdHome = await assertOwnedBirdHome({
    scope: options.scope,
    io: options.io,
    missingIdentityMessage: `Planning storage requires an existing validated birdHome. ${NEW_RUN_REMEDY}`,
  });
  const plansDirectory = join(birdHome, "plans");
  const plansDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: plansDirectory,
    label: "plans directory",
    expectedIdentity: options.expectedPlansIdentity,
    io: options.io,
  });
  const runDirectory = join(plansDirectory, runId);
  if (
    dirname(runDirectory) !== plansDirectory ||
    basename(runDirectory) !== runId
  ) {
    throw new Error("Unsafe plan directory: must reside directly under plans.");
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "plan run directory",
    expectedIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  return {
    birdHome,
    plansDirectory,
    plansDirectoryIdentity,
    runDirectory,
    runDirectoryIdentity,
  };
}

/** Fails closed if `.publication-blocked` exists or cannot be inspected. */
export async function assertNoBlockingMarker(
  options: Readonly<{
    runDirectory: string;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const markerPath = join(options.runDirectory, BLOCKING_MARKER_FILENAME);
  try {
    await options.io.lstat(markerPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw new Error(
      `Failed to inspect blocking marker for run ${options.runId}. ${NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
  throw new Error(
    `Planning run ${options.runId} is blocked after an interrupted publication or uncertain sync. ${NEW_RUN_REMEDY}`,
  );
}

/** Verifies `dirHandle` stats remain a real owned `0700` directory. */
function _assertPrivateDirectoryHandleStats(
  options: Readonly<{
    stats: BigIntStats;
    label: string;
    expectedIdentity: Readonly<FileIdentity>;
  }>,
): void {
  const { stats, label, expectedIdentity } = options;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${label}: handle is not a real directory.`);
  }
  if (
    typeof process.getuid === "function" &&
    stats.uid !== BigInt(process.getuid())
  ) {
    throw new Error(`Unsafe ${label}: unexpected directory owner.`);
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(`Unsafe ${label}: directory permissions must be 0700.`);
  }
  if (
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: expectedIdentity,
    })
  ) {
    throw new Error(`Unsafe ${label}: directory handle identity drifted.`);
  }
}

/** Opens and fsyncs a private directory handle, verifying its identity. */
export async function syncPrivateDirectory(
  options: Readonly<{
    directoryPath: string;
    expectedIdentity: Readonly<FileIdentity>;
    label: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_DIRECTORY ?? 0);
  const directoryHandle = await options.io.open(
    options.directoryPath,
    openFlags,
  );
  try {
    const handleStats = await directoryHandle.stat({ bigint: true });
    _assertPrivateDirectoryHandleStats({
      stats: handleStats,
      label: options.label,
      expectedIdentity: options.expectedIdentity,
    });
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
}

/** Verifies no leftover lock, temporary, blocking, or extra files exist. */
export async function assertCleanRunDirectoryEntries(
  options: Readonly<{
    runDirectory: string;
    runId: string;
    allowLock: boolean;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const entries = await options.io.readdir(options.runDirectory);
  if (entries.includes(BLOCKING_MARKER_FILENAME)) {
    await assertNoBlockingMarker(options);
  }
  if (!options.allowLock && entries.includes(LOCK_FILENAME)) {
    throw new PlanRunLockedError(options.runId);
  }
  const allowedEntries = new Set<string>(
    options.allowLock
      ? [LOCK_FILENAME, PROGRESS_FILENAME, DRAFT_FILENAME, DECISION_FILENAME]
      : [PROGRESS_FILENAME, DRAFT_FILENAME, DECISION_FILENAME],
  );
  const unexpected = entries.find((entry) => {
    return !allowedEntries.has(entry);
  });
  if (unexpected !== undefined) {
    throw new Error(
      `Planning run ${options.runId} contains blocking, lock, or interrupted artifact ${unexpected}. ${NEW_RUN_REMEDY}`,
    );
  }
}

/** Asserts that `filePath` does not exist on disk without following links. */
export async function assertPlanFileAbsent(
  options: Readonly<{
    filePath: string;
    label: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await options.io.lstat(options.filePath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw new Error(`Failed to inspect ${options.label}.`, { cause: error });
  }
  throw new Error(
    `Unsafe planning run: found unreferenced or unexpected ${options.label}. ${NEW_RUN_REMEDY}`,
  );
}

/** Checks whether `filePath` exists (`ENOENT` returns `false`). */
export async function doesPlanFileExist(
  options: Readonly<{ filePath: string; io: EffectivePlanStoreIo }>,
): Promise<boolean> {
  try {
    await options.io.lstat(options.filePath, { bigint: true });
    return true;
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * Verifies one private plan file's path stats match `expectedIdentity`
 * (and optional `expectedSize`) as a `0600` single-link regular file.
 */
export async function assertPrivatePlanFileOnDisk(
  options: Readonly<{
    filePath: string;
    label: string;
    expectedIdentity: Readonly<DecimalFileIdentity>;
    expectedSize?: bigint;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const stats = await options.io.lstat(options.filePath, { bigint: true });
  assertPrivateRegularFileStats({
    stats,
    label: options.label,
    expectedIdentity: createFileIdentityFromDecimalIdentity(
      options.expectedIdentity,
    ),
    expectedSize: options.expectedSize,
  });
}

/** Ensures `<birdHome>/plans` exists as a private `0700` real directory. */
async function _ensurePrivatePlansRoot(
  options: Readonly<{ scope: WorkspaceScope; io: EffectivePlanStoreIo }>,
): Promise<{
  birdHome: string;
  plansDirectory: string;
  plansDirectoryIdentity: FileIdentity;
}> {
  const birdHome = await assertOwnedBirdHome({
    scope: options.scope,
    io: options.io,
    missingIdentityMessage: `Planning storage requires an existing validated birdHome. ${NEW_RUN_REMEDY}`,
  });
  const plansDirectory = join(birdHome, "plans");
  try {
    await options.io.mkdir(plansDirectory, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw new Error("Failed to create private plans directory.", {
        cause: error,
      });
    }
  }
  const plansDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: plansDirectory,
    label: "plans directory",
    io: options.io,
  });
  return { birdHome, plansDirectory, plansDirectoryIdentity };
}

/** Creates an exclusive `0700` `<birdHome>/plans/<runId>` directory. */
export async function createNewRunDirectory(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedPlanDirectories> {
  const { birdHome, plansDirectory, plansDirectoryIdentity } =
    await _ensurePrivatePlansRoot({ scope: options.scope, io: options.io });
  const runDirectory = join(plansDirectory, options.runId);
  try {
    await options.io.mkdir(runDirectory, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      throw new Error(
        `Planning run directory already exists for ${options.runId}. ${NEW_RUN_REMEDY}`,
        { cause: error },
      );
    }
    throw new Error("Failed to create exclusive plan run directory.", {
      cause: error,
    });
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "plan run directory",
    io: options.io,
  });
  await syncPrivateDirectory({
    directoryPath: plansDirectory,
    expectedIdentity: plansDirectoryIdentity,
    label: "plans directory",
    io: options.io,
  });
  return {
    birdHome,
    plansDirectory,
    plansDirectoryIdentity,
    runDirectory,
    runDirectoryIdentity,
  };
}

/** Removes an empty run directory when creation fails before publication. */
export async function cleanupEmptyCreatedRunDirectory(
  options: Readonly<{
    directories: VerifiedPlanDirectories;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await assertPrivateRealDirectory({
      directoryPath: options.directories.runDirectory,
      label: "plan run directory",
      expectedIdentity: options.directories.runDirectoryIdentity,
      io: options.io,
    });
    await options.io.rmdir(options.directories.runDirectory);
  } catch {
    // Keep any directory that already recorded a blocking marker or file.
  }
}
