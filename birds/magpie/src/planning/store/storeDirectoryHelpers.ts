import { assertPrivateRegularFileStats } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import {
  assertCleanRecordEntries,
  assertNoRecordBlockingMarker,
  assertRecordDirectoryChain,
  cleanupEmptyRecordDirectory,
  createRecordDirectory,
} from "../../privateRecords/recordDirectoryHelpers.ts";
import {
  createFileIdentityFromDecimalIdentity,
  type DecimalFileIdentity,
} from "../sharedHelpers/fileIdentityHelpers.ts";
import {
  createPlanDirectoriesFromRecord,
  createPlanRecordDescriptor,
  createPlanRecordRef,
  createRecordDirectoriesFromPlan,
} from "./planRecordHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PlanDirectoryChainOptions,
  VerifiedPlanDirectories,
} from "./store.types.ts";
import { NEW_RUN_REMEDY } from "./store.constants.ts";
import { withPlanRunLockedError } from "./storeLockError.ts";

/** Validates `<birdHome>/plans/<runId>` as private `0700` real directories. */
export async function assertPlanDirectoryChain(
  options: Readonly<PlanDirectoryChainOptions>,
): Promise<VerifiedPlanDirectories> {
  const directories = await assertRecordDirectoryChain({
    ref: createPlanRecordRef(options),
    expectedCollectionIdentity: options.expectedPlansIdentity,
    expectedRecordIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  return createPlanDirectoriesFromRecord(directories);
}

/** Fails closed if `.publication-blocked` exists or cannot be inspected. */
export async function assertNoBlockingMarker(
  options: Readonly<{
    runDirectory: string;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  return assertNoRecordBlockingMarker({
    ref: createPlanRecordDescriptor(options.runId),
    recordDirectory: options.runDirectory,
    io: options.io,
  });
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
  return withPlanRunLockedError({
    runId: options.runId,
    run: () => {
      return assertCleanRecordEntries({
        ref: createPlanRecordDescriptor(options.runId),
        recordDirectory: options.runDirectory,
        allowLock: options.allowLock,
        io: options.io,
      });
    },
  });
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

/** Creates an exclusive `0700` `<birdHome>/plans/<runId>` directory. */
export async function createNewRunDirectory(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedPlanDirectories> {
  const directories = await createRecordDirectory({
    ref: createPlanRecordRef(options),
    io: options.io,
  });
  return createPlanDirectoriesFromRecord(directories);
}

/** Removes an empty run directory when creation fails before publication. */
export async function cleanupEmptyCreatedRunDirectory(
  options: Readonly<{
    directories: VerifiedPlanDirectories;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  return cleanupEmptyRecordDirectory({
    collection: "plans",
    directories: createRecordDirectoriesFromPlan(options.directories),
    io: options.io,
  });
}
