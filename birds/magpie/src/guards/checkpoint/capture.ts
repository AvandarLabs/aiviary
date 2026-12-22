import type { Workspace } from "../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_BYTES,
  type Checkpoint,
  type CheckpointDelta,
  type CheckpointManifest,
  type CheckpointObservation,
  type ManifestEntry,
  type PrivateRunStorage,
  type PublishedManifest,
  type WorkspaceEnumerationDetail,
  type WorkspaceSnapshot,
} from "./checkpoint.types.ts";
import { assertWorkspaceCwdIntact } from "./enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "./enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { inspectRegularFileAndHash } from "./fileCaptureHelpers.ts";
import {
  assertTrackedPathStillAbsent,
  rescanWorkspace,
} from "./rescanHelpers.ts";
import {
  cleanupFailedRunDirectory,
  publishManifestAtomically,
} from "./storageHelpers/manifestStorageHelpers.ts";
import {
  createPrivateRunStorage,
  openExclusivePrivateBlob,
} from "./storageHelpers/storageHelpers.ts";
import { createRetainedPathTracker } from "./treeIdentity/createRetainedPathTracker.ts";
import { createTreeIdentity } from "./treeIdentity/createTreeIdentity.ts";

type CapturePathOptions = {
  workspace: Workspace;
  relativePath: string;
  isEnumeratedAbsent: boolean;
  filesDirectory: string;
  remainingBytes: number;
};

type CheckpointHandleOptions = {
  workspace: Workspace;
  storage: PrivateRunStorage;
  manifest: PublishedManifest;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  baselineSnapshot: WorkspaceSnapshot;
  baselinePaths: Set<string>;
};

/** Captures one enumerated path into private storage and returns its entry. */
async function _captureOnePath(
  options: Readonly<CapturePathOptions>,
): Promise<ManifestEntry> {
  if (options.isEnumeratedAbsent) {
    await assertTrackedPathStillAbsent({
      workspace: options.workspace,
      relativePath: options.relativePath,
    });
    return { path: options.relativePath, status: "absent" };
  }
  const openedBlob = await openExclusivePrivateBlob({
    filesDirectory: options.filesDirectory,
  });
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
  options: Readonly<{
    workspace: Workspace;
    enumeration: WorkspaceEnumerationDetail;
    storage: PrivateRunStorage;
  }>,
): Promise<{ entries: ManifestEntry[]; baselineSnapshot: WorkspaceSnapshot }> {
  const entries: ManifestEntry[] = [];
  const baselineSnapshot: WorkspaceSnapshot = {
    presentFiles: new Map(),
    absentPaths: new Set(),
    incomparablePaths: new Set(),
    totalBytes: 0,
  };
  for (const relativePath of options.enumeration.paths) {
    const entry = await _captureOnePath({
      workspace: options.workspace,
      relativePath,
      isEnumeratedAbsent: options.enumeration.absentPaths.has(relativePath),
      filesDirectory: options.storage.filesDirectory,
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

/** Builds the set of retained paths across previous and baseline snapshots. */
function _buildRetainedPathSet(
  options: Readonly<{
    baselinePaths: ReadonlySet<string>;
    previousSnapshot: WorkspaceSnapshot | undefined;
  }>,
): Set<string> {
  const retainedPaths = new Set<string>();
  if (options.previousSnapshot !== undefined) {
    options.previousSnapshot.presentFiles.forEach((_record, relativePath) => {
      retainedPaths.add(relativePath);
    });
  }
  options.baselinePaths.forEach((relativePath) => {
    retainedPaths.add(relativePath);
  });
  return retainedPaths;
}

/** Compares two snapshots by presence, POSIX mode, size, and SHA-256 digest. */
function _compareSnapshots(
  options: Readonly<{
    previousSnapshot: WorkspaceSnapshot;
    currentSnapshot: WorkspaceSnapshot;
  }>,
): CheckpointDelta | "unknown" {
  const { previousSnapshot, currentSnapshot } = options;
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

/** Runs one observation pass and returns the updated observation state. */
async function _runObservationStep(
  options: Readonly<{
    workspace: Workspace;
    baselinePaths: ReadonlySet<string>;
    previousSnapshot: WorkspaceSnapshot | undefined;
  }>,
): Promise<{
  outcome: CheckpointObservation;
  updatedSnapshot: WorkspaceSnapshot | undefined;
}> {
  const retainedPaths = _buildRetainedPathSet({
    baselinePaths: options.baselinePaths,
    previousSnapshot: options.previousSnapshot,
  });
  const currentSnapshot = await rescanWorkspace({
    workspace: options.workspace,
    retainedPaths,
  }).catch(() => {
    return undefined;
  });
  if (
    currentSnapshot === undefined ||
    currentSnapshot.incomparablePaths.size > 0
  ) {
    return { outcome: "unknown", updatedSnapshot: undefined };
  }
  if (options.previousSnapshot === undefined) {
    return { outcome: "unknown", updatedSnapshot: currentSnapshot };
  }
  const deltaCounts = _compareSnapshots({
    previousSnapshot: options.previousSnapshot,
    currentSnapshot,
  });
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
  options: Readonly<{
    workspace: Workspace;
    baselineSnapshot: WorkspaceSnapshot;
    baselinePaths: ReadonlySet<string>;
  }>,
): Promise<CheckpointDelta | "unknown"> {
  const currentSnapshot = await rescanWorkspace({
    workspace: options.workspace,
    retainedPaths: options.baselinePaths,
  }).catch(() => {
    return undefined;
  });
  return currentSnapshot === undefined
    ? "unknown"
    : _compareSnapshots({
        previousSnapshot: options.baselineSnapshot,
        currentSnapshot,
      });
}

/** Serializes `observe()` executions while feeding clean snapshots to tree. */
function _createSerializedObserve(
  options: Readonly<{
    workspace: Workspace;
    baselineSnapshot: WorkspaceSnapshot;
    baselinePaths: ReadonlySet<string>;
    onObservedSnapshot: (snapshot: Readonly<WorkspaceSnapshot>) => void;
  }>,
): () => Promise<CheckpointObservation> {
  let previousSnapshot: WorkspaceSnapshot | undefined =
    options.baselineSnapshot;
  let observeQueue: Promise<void> = Promise.resolve();

  const observeOnce = async (): Promise<CheckpointObservation> => {
    const stepResult = await _runObservationStep({
      workspace: options.workspace,
      baselinePaths: options.baselinePaths,
      previousSnapshot,
    });
    previousSnapshot = stepResult.updatedSnapshot;
    if (stepResult.updatedSnapshot !== undefined) {
      options.onObservedSnapshot(stepResult.updatedSnapshot);
    }
    return stepResult.outcome;
  };

  return () => {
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
  };
}

/** Builds the `Checkpoint` handle with distinct baseline and previous maps. */
function _createCheckpointHandle(
  options: Readonly<CheckpointHandleOptions>,
): Checkpoint {
  const {
    workspace,
    storage,
    manifest,
    sourceMode,
    omissions,
    baselineSnapshot,
    baselinePaths,
  } = options;
  const retainedTracker = createRetainedPathTracker({
    isCaseInsensitive: workspace.isCaseInsensitive,
    initialPaths: baselinePaths,
  });
  const tree = createTreeIdentity({
    workspace,
    storage,
    manifest,
    sourceMode,
    omissions,
    baselinePaths,
    retainedTracker,
  });
  return {
    directory: storage.runDirectory,
    tree,
    observe: _createSerializedObserve({
      workspace,
      baselineSnapshot,
      baselinePaths,
      onObservedSnapshot: (snapshot) => {
        retainedTracker.recordSnapshot(snapshot);
      },
    }),
    delta: () => {
      return _measureBaselineDelta({
        workspace,
        baselineSnapshot,
        baselinePaths,
      });
    },
  };
}

/**
 * Captures a private working-tree baseline for `workspace` and returns a
 * `Checkpoint` handle exposing `directory`, `tree`, `observe()`, and `delta()`.
 *
 * Called lazily by `createRun` (wired via `bindGuards`) before the first
 * mutating tool call executes.
 */
export async function capture(
  workspace: Readonly<Workspace>,
): Promise<Checkpoint> {
  await assertWorkspaceCwdIntact(workspace);
  const enumeration = await enumerateDetailed({ workspace });
  const storage = await createPrivateRunStorage({ workspace });
  try {
    // Capture every blob before publishing manifest.json on success.
    const { entries, baselineSnapshot } = await _captureAllEntries({
      workspace,
      enumeration,
      storage,
    });
    await assertWorkspaceCwdIntact(workspace);
    const manifest: CheckpointManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      cwd: workspace.cwd,
      sourceMode: enumeration.sourceMode,
      omissions: enumeration.omissions,
      entries,
    };
    const publishedManifest = await publishManifestAtomically({
      runDirectory: storage.runDirectory,
      manifest,
    });
    const baselinePaths = new Set<string>(enumeration.paths);
    return _createCheckpointHandle({
      workspace,
      storage,
      manifest: publishedManifest,
      sourceMode: enumeration.sourceMode,
      omissions: enumeration.omissions,
      baselineSnapshot,
      baselinePaths,
    });
  } catch (error: unknown) {
    await cleanupFailedRunDirectory(storage);
    throw error;
  }
}
