import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  HeldRecordLock,
  RecordDescriptor,
  RecordRef,
  VerifiedRecordDirectories,
} from "../../privateRecords/privateRecords.types.ts";
import type { HeldPlanLock, VerifiedPlanDirectories } from "./store.types.ts";
import { NEW_RUN_REMEDY } from "./store.constants.ts";

/** Names one planning run for the shared private record code. */
export function createPlanRecordDescriptor(runId: string): RecordDescriptor {
  return { collection: "plans", id: runId, remedy: NEW_RUN_REMEDY };
}

/** Points the shared private record code at one planning run. */
export function createPlanRecordRef(
  options: Readonly<{ scope: WorkspaceScope; runId: string }>,
): RecordRef {
  return {
    ...createPlanRecordDescriptor(options.runId),
    scope: options.scope,
  };
}

/** Renames shared record directories to the planning store's fields. */
export function createPlanDirectoriesFromRecord(
  directories: Readonly<VerifiedRecordDirectories>,
): VerifiedPlanDirectories {
  return {
    birdHome: directories.birdHome,
    plansDirectory: directories.collectionDirectory,
    plansDirectoryIdentity: directories.collectionDirectoryIdentity,
    runDirectory: directories.recordDirectory,
    runDirectoryIdentity: directories.recordDirectoryIdentity,
  };
}

/** Renames planning directories back to the shared record fields. */
export function createRecordDirectoriesFromPlan(
  directories: Readonly<VerifiedPlanDirectories>,
): VerifiedRecordDirectories {
  return {
    birdHome: directories.birdHome,
    collectionDirectory: directories.plansDirectory,
    collectionDirectoryIdentity: directories.plansDirectoryIdentity,
    recordDirectory: directories.runDirectory,
    recordDirectoryIdentity: directories.runDirectoryIdentity,
  };
}

/** Presents a held shared lock with the planning store's fields. */
export function createPlanLockFromRecord(
  lock: Readonly<HeldRecordLock>,
): HeldPlanLock {
  return {
    ...lock,
    directories: createPlanDirectoriesFromRecord(lock.directories),
  };
}

/** Presents a held planning lock with the shared record fields. */
export function createRecordLockFromPlan(
  lock: Readonly<HeldPlanLock>,
): HeldRecordLock {
  return {
    ...lock,
    directories: createRecordDirectoriesFromPlan(lock.directories),
  };
}
