import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { getErrnoCode } from "../safety/pathsGitHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
  type Checkpoint,
  type CheckpointDelta,
  type CheckpointManifest,
  type CheckpointObservation,
  type ManifestEntry,
  type PrivateRunStorage,
  type SnapshotFileRecord,
  type WorkspaceEnumerationDetail,
  type WorkspaceSnapshot,
} from "./checkpoint.types.ts";
import { enumerateDetailed } from "./enumerate.ts";
import {
  assertWorkspaceCwdIntact,
  buildPathComparisonKey,
  createNestedRepoChecker,
  findLexicalExclusion,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "./enumerateHelpers.ts";
import {
  compareSnapshots,
  inspectRegularFileAndHash,
} from "./fileCaptureHelpers.ts";
import {
  cleanupFailedRunDirectory,
  createPrivateRunStorage,
  openExclusivePrivateBlob,
  publishManifestAtomically,
} from "./storageHelpers.ts";

type CapturePathOptions = {
  workspace: Readonly<Workspace>;
  relativePath: string;
  isEnumeratedAbsent: boolean;
  filesDirectory: string;
  remainingBytes: number;
};

type RescanRetainedPathOptions = {
  workspace: Readonly<Workspace>;
  relativePath: string;
  countedFileTotal: number;
  remainingBytes: number;
  nestedRepoChecker: NestedRepoChecker;
};

type RetainedRescanOutcome =
  | { status: "absent" }
  | { status: "incomparable" }
  | { status: "present"; relativePath: string; record: SnapshotFileRecord };

type CheckpointHandleOptions = {
  workspace: Readonly<Workspace>;
  directory: string;
  baselineSnapshot: WorkspaceSnapshot;
  baselinePaths: Set<string>;
};

/** Verifies a tracked-absent path remains absent with safe parent dirs. */
async function _assertTrackedPathStillAbsent(
  workspace: Readonly<Workspace>,
  relativePath: string,
): Promise<void> {
  const segments = validateRelativePathSegments(relativePath);
  let currentPath = workspace.cwd;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    try {
      const parentStats = await lstat(currentPath, { bigint: true });
      if (parentStats.isSymbolicLink()) {
        throw new Error("Refused symlink parent for tracked-absent path.");
      }
      if (!parentStats.isDirectory()) {
        if (parentStats.isFile()) {
          return;
        }
        throw new Error("Unsafe non-directory parent for tracked-absent path.");
      }
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return;
      }
      throw error;
    }
  }
  const leafPath = join(workspace.cwd, ...segments);
  try {
    await lstat(leafPath, { bigint: true });
    throw new Error("Tracked-absent path appeared concurrently during scan.");
  } catch (error: unknown) {
    if (getErrnoCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Captures one enumerated path into private storage and returns its entry. */
async function _captureOnePath(
  options: Readonly<CapturePathOptions>,
): Promise<ManifestEntry> {
  if (options.isEnumeratedAbsent) {
    await _assertTrackedPathStillAbsent(
      options.workspace,
      options.relativePath,
    );
    return { path: options.relativePath, status: "absent" };
  }
  const openedBlob = await openExclusivePrivateBlob(options.filesDirectory);
  try {
    const captured = await inspectRegularFileAndHash({
      workspace: options.workspace,
      relativePath: options.relativePath,
      remainingBytes: options.remainingBytes,
      destinationHandle: openedBlob.fileHandle,
    });
    return {
      path: options.relativePath,
      status: "present",
      id: openedBlob.blobId,
      mode: captured.mode,
      size: captured.size,
      sha256: captured.sha256,
    };
  } finally {
    await openedBlob.fileHandle.close();
  }
}

/** Captures all enumerated workspace paths into `storage` within byte cap. */
async function _captureAllEntries(
  workspace: Readonly<Workspace>,
  enumeration: Readonly<WorkspaceEnumerationDetail>,
  storage: Readonly<PrivateRunStorage>,
): Promise<{ entries: ManifestEntry[]; baselineSnapshot: WorkspaceSnapshot }> {
  const entries: ManifestEntry[] = [];
  const baselineSnapshot: WorkspaceSnapshot = {
    presentFiles: new Map(),
    absentPaths: new Set(),
    incomparablePaths: new Set(),
    totalBytes: 0,
  };
  for (const relativePath of enumeration.paths) {
    const entry = await _captureOnePath({
      workspace,
      relativePath,
      isEnumeratedAbsent: enumeration.absentPaths.has(relativePath),
      filesDirectory: storage.filesDirectory,
      remainingBytes: MAX_CHECKPOINT_BYTES - baselineSnapshot.totalBytes,
    });
    entries.push(entry);
    if (entry.status === "absent") {
      baselineSnapshot.absentPaths.add(entry.path);
    } else {
      baselineSnapshot.totalBytes += entry.size;
      baselineSnapshot.presentFiles.set(entry.path, {
        mode: entry.mode,
        size: entry.size,
        sha256: entry.sha256,
      });
    }
  }
  return { entries, baselineSnapshot };
}

/** Checks one parent directory of a retained path for absence or safety. */
async function _inspectOneRetainedParent(
  workspace: Readonly<Workspace>,
  parentPath: string,
  nestedRepoChecker: NestedRepoChecker,
): Promise<"ready" | "absent" | "incomparable"> {
  let parentStats: BigIntStats;
  try {
    parentStats = await lstat(parentPath, { bigint: true });
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "absent";
    }
    throw error;
  }
  if (parentStats.isSymbolicLink()) {
    throw new Error("Refused symlink parent during retained path rescan.");
  }
  if (!parentStats.isDirectory()) {
    if (parentStats.isFile()) {
      return "absent";
    }
    throw new Error("Unsafe parent encountered during retained path rescan.");
  }
  const identity: FileIdentity = { dev: parentStats.dev, ino: parentStats.ino };
  const isExcluded =
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: parentPath,
      identity,
    }) || (await nestedRepoChecker.isNestedRepo(parentPath));
  return isExcluded ? "incomparable" : "ready";
}

/** Walks retained parents, keeping absence distinct from excluded dirs. */
async function _inspectRetainedPathParents(
  workspace: Readonly<Workspace>,
  segments: readonly string[],
  nestedRepoChecker: NestedRepoChecker,
): Promise<"ready" | "absent" | "incomparable"> {
  let currentPath = workspace.cwd;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const parentState = await _inspectOneRetainedParent(
      workspace,
      currentPath,
      nestedRepoChecker,
    );
    if (parentState !== "ready") {
      return parentState;
    }
  }
  return "ready";
}

/** Classifies a retained leaf as eligible, absent, or incomparable. */
async function _inspectRetainedLeaf(
  workspace: Readonly<Workspace>,
  absolutePath: string,
): Promise<"eligible" | "absent" | "incomparable"> {
  let leafStats: BigIntStats;
  try {
    leafStats = await lstat(absolutePath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCode(error) === "ENOENT") {
      return "absent";
    }
    throw error;
  }
  const identity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({ workspace, absolutePath, identity }) ||
    leafStats.isSymbolicLink() ||
    !leafStats.isFile() ||
    leafStats.nlink > 1n
  ) {
    return "incomparable";
  }
  return "eligible";
}

/** Determines whether a retained path is eligible, absent, or incomparable. */
async function _inspectRetainedPathState(
  workspace: Readonly<Workspace>,
  relativePath: string,
  nestedRepoChecker: NestedRepoChecker,
): Promise<"eligible" | "absent" | "incomparable"> {
  const segments = validateRelativePathSegments(relativePath);
  if (
    findLexicalExclusion({
      segments,
      isCaseInsensitive: workspace.isCaseInsensitive,
    }) !== undefined
  ) {
    return "incomparable";
  }
  const parentState = await _inspectRetainedPathParents(
    workspace,
    segments,
    nestedRepoChecker,
  );
  if (parentState !== "ready") {
    return parentState;
  }
  return _inspectRetainedLeaf(workspace, join(workspace.cwd, ...segments));
}

/** Resolves live on-disk relative casing on case-insensitive filesystems. */
async function _resolveLiveRetainedRelativePath(
  workspace: Readonly<Workspace>,
  relativePath: string,
): Promise<string> {
  if (!workspace.isCaseInsensitive) {
    return relativePath;
  }
  const segments = validateRelativePathSegments(relativePath);
  const canonicalAbsolute = await realpath(join(workspace.cwd, ...segments));
  const cwdPrefix = workspace.cwd.endsWith(sep)
    ? workspace.cwd
    : `${workspace.cwd}${sep}`;
  if (!canonicalAbsolute.startsWith(cwdPrefix)) {
    throw new Error("Retained file resolved outside canonical workspace root.");
  }
  const liveRelativePath = canonicalAbsolute
    .slice(cwdPrefix.length)
    .split(sep)
    .join("/");
  validateRelativePathSegments(liveRelativePath);
  const originalKey = buildPathComparisonKey(relativePath, true);
  const liveKey = buildPathComparisonKey(liveRelativePath, true);
  if (liveKey !== originalKey) {
    throw new Error("Retained file path target changed during rescan.");
  }
  return liveRelativePath;
}

/** Rescans one retained path that is no longer returned by enumeration. */
async function _rescanRetainedOnlyPath(
  options: Readonly<RescanRetainedPathOptions>,
): Promise<RetainedRescanOutcome> {
  const state = await _inspectRetainedPathState(
    options.workspace,
    options.relativePath,
    options.nestedRepoChecker,
  );
  if (state === "absent") {
    return { status: "absent" };
  }
  if (state === "incomparable") {
    return { status: "incomparable" };
  }
  const liveRelativePath = await _resolveLiveRetainedRelativePath(
    options.workspace,
    options.relativePath,
  );
  if (options.countedFileTotal + 1 > MAX_CHECKPOINT_FILES) {
    throw new Error("Rescan exceeded checkpoint file count limit.");
  }
  const inspected = await inspectRegularFileAndHash({
    workspace: options.workspace,
    relativePath: liveRelativePath,
    remainingBytes: options.remainingBytes,
  });
  return {
    status: "present",
    relativePath: liveRelativePath,
    record: {
      mode: inspected.mode,
      size: inspected.size,
      sha256: inspected.sha256,
    },
  };
}

/** Hashes all paths returned by live enumeration into a fresh snapshot. */
async function _rescanEnumeratedPaths(
  workspace: Readonly<Workspace>,
  enumeration: Readonly<WorkspaceEnumerationDetail>,
): Promise<{ snapshot: WorkspaceSnapshot; enumeratedKeys: Set<string> }> {
  const snapshot: WorkspaceSnapshot = {
    presentFiles: new Map(),
    absentPaths: new Set(),
    incomparablePaths: new Set(),
    totalBytes: 0,
  };
  const enumeratedKeys = new Set<string>();
  for (const relativePath of enumeration.paths) {
    enumeratedKeys.add(
      buildPathComparisonKey(relativePath, workspace.isCaseInsensitive),
    );
    if (enumeration.absentPaths.has(relativePath)) {
      await _assertTrackedPathStillAbsent(workspace, relativePath);
      snapshot.absentPaths.add(relativePath);
      continue;
    }
    const inspected = await inspectRegularFileAndHash({
      workspace,
      relativePath,
      remainingBytes: MAX_CHECKPOINT_BYTES - snapshot.totalBytes,
    });
    snapshot.totalBytes += inspected.size;
    snapshot.presentFiles.set(relativePath, {
      mode: inspected.mode,
      size: inspected.size,
      sha256: inspected.sha256,
    });
  }
  return { snapshot, enumeratedKeys };
}

/** Re-enumerates and hashes the workspace while retaining captured paths. */
async function _rescanWorkspace(
  workspace: Readonly<Workspace>,
  retainedPaths: ReadonlySet<string>,
): Promise<WorkspaceSnapshot> {
  await assertWorkspaceCwdIntact(workspace);
  const enumeration = await enumerateDetailed(workspace);
  const { snapshot, enumeratedKeys } = await _rescanEnumeratedPaths(
    workspace,
    enumeration,
  );
  const seenKeys = new Set<string>(enumeratedKeys);
  let countedFileTotal = enumeration.paths.length;
  const nestedRepoChecker = createNestedRepoChecker();
  for (const retainedPath of retainedPaths) {
    const key = buildPathComparisonKey(
      retainedPath,
      workspace.isCaseInsensitive,
    );
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    const outcome = await _rescanRetainedOnlyPath({
      workspace,
      relativePath: retainedPath,
      countedFileTotal,
      remainingBytes: MAX_CHECKPOINT_BYTES - snapshot.totalBytes,
      nestedRepoChecker,
    });
    if (outcome.status === "absent") {
      snapshot.absentPaths.add(retainedPath);
    } else if (outcome.status === "incomparable") {
      snapshot.incomparablePaths.add(retainedPath);
    } else {
      countedFileTotal += 1;
      snapshot.totalBytes += outcome.record.size;
      snapshot.presentFiles.set(outcome.relativePath, outcome.record);
    }
  }
  await assertWorkspaceCwdIntact(workspace);
  return snapshot;
}

/** Builds the set of retained paths across previous and baseline snapshots. */
function _buildRetainedPathSet(
  baselinePaths: ReadonlySet<string>,
  previousSnapshot: Readonly<WorkspaceSnapshot> | undefined,
): Set<string> {
  const retainedPaths = new Set<string>();
  if (previousSnapshot !== undefined) {
    previousSnapshot.presentFiles.forEach((_record, relativePath) => {
      retainedPaths.add(relativePath);
    });
  }
  baselinePaths.forEach((relativePath) => {
    retainedPaths.add(relativePath);
  });
  return retainedPaths;
}

/** Runs one observation pass and returns the updated observation state. */
async function _runObservationStep(
  workspace: Readonly<Workspace>,
  baselinePaths: ReadonlySet<string>,
  previousSnapshot: Readonly<WorkspaceSnapshot> | undefined,
): Promise<{
  outcome: CheckpointObservation;
  updatedSnapshot: WorkspaceSnapshot | undefined;
}> {
  const retainedPaths = _buildRetainedPathSet(baselinePaths, previousSnapshot);
  let currentSnapshot: WorkspaceSnapshot;
  try {
    currentSnapshot = await _rescanWorkspace(workspace, retainedPaths);
  } catch {
    return { outcome: "unknown", updatedSnapshot: undefined };
  }
  if (currentSnapshot.incomparablePaths.size > 0) {
    return { outcome: "unknown", updatedSnapshot: undefined };
  }
  if (previousSnapshot === undefined) {
    return { outcome: "unknown", updatedSnapshot: currentSnapshot };
  }
  const deltaCounts = compareSnapshots(previousSnapshot, currentSnapshot);
  if (deltaCounts === "unknown") {
    return { outcome: "unknown", updatedSnapshot: undefined };
  }
  const totalChanges =
    deltaCounts.added + deltaCounts.changed + deltaCounts.deleted;
  return {
    outcome: totalChanges > 0 ? "changed" : "unchanged",
    updatedSnapshot: currentSnapshot,
  };
}

/** Computes live workspace delta against the immutable baseline snapshot. */
async function _measureBaselineDelta(
  workspace: Readonly<Workspace>,
  baselineSnapshot: Readonly<WorkspaceSnapshot>,
  baselinePaths: ReadonlySet<string>,
): Promise<CheckpointDelta | "unknown"> {
  try {
    const currentSnapshot = await _rescanWorkspace(workspace, baselinePaths);
    return compareSnapshots(baselineSnapshot, currentSnapshot);
  } catch {
    return "unknown";
  }
}

/** Builds the `Checkpoint` handle with distinct baseline and previous maps. */
function _createCheckpointHandle(
  options: Readonly<CheckpointHandleOptions>,
): Checkpoint {
  const { workspace, directory, baselineSnapshot, baselinePaths } = options;
  let previousSnapshot: WorkspaceSnapshot | undefined = baselineSnapshot;
  let observeQueue: Promise<void> = Promise.resolve();

  const observeOnce = async (): Promise<CheckpointObservation> => {
    const stepResult = await _runObservationStep(
      workspace,
      baselinePaths,
      previousSnapshot,
    );
    previousSnapshot = stepResult.updatedSnapshot;
    return stepResult.outcome;
  };

  return {
    directory,
    observe: () => {
      const scheduled = observeQueue.then(observeOnce, observeOnce);
      observeQueue = scheduled.then(
        () => {
          return undefined;
        },
        () => {
          return undefined;
        },
      );
      return scheduled;
    },
    delta: () => {
      return _measureBaselineDelta(workspace, baselineSnapshot, baselinePaths);
    },
  };
}

/**
 * Captures working-tree regular file bytes, modes, digests, and tracked
 * absence into an exclusive private directory under `<birdHome>/guards/<run>/`
 * and publishes a complete manifest only after all reads succeed.
 */
export async function capture(
  workspace: Readonly<Workspace>,
): Promise<Checkpoint> {
  await assertWorkspaceCwdIntact(workspace);
  const enumeration = await enumerateDetailed(workspace);
  const storage = await createPrivateRunStorage(workspace);
  try {
    const { entries, baselineSnapshot } = await _captureAllEntries(
      workspace,
      enumeration,
      storage,
    );
    await assertWorkspaceCwdIntact(workspace);
    const manifest: CheckpointManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      cwd: workspace.cwd,
      sourceMode: enumeration.sourceMode,
      omissions: enumeration.omissions,
      entries,
    };
    await publishManifestAtomically({
      runDirectory: storage.runDirectory,
      manifest,
    });
    const baselinePaths = new Set<string>(enumeration.paths);
    return _createCheckpointHandle({
      workspace,
      directory: storage.runDirectory,
      baselineSnapshot,
      baselinePaths,
    });
  } catch (error: unknown) {
    await cleanupFailedRunDirectory(storage);
    throw error;
  }
}
