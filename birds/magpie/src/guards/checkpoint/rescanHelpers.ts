import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { getErrnoCodeFromError } from "../safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { FileIdentity, WorkspaceScope } from "../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
  type SnapshotFileRecord,
  type WorkspaceEnumerationDetail,
  type WorkspaceRescanSnapshot,
  type WorkspaceSnapshot,
} from "./checkpoint.types.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  findLexicalExclusion,
  isProtectedWorkspacePathOrIdentity,
  makePathComparisonKeyFromRelativePath,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "./enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "./enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { inspectRegularFileAndHash } from "./fileCaptureHelpers.ts";

type RescanRetainedPathOptions = {
  workspace: WorkspaceScope;
  relativePath: string;
  countedFileTotal: number;
  remainingBytes: number;
  nestedRepoChecker: NestedRepoChecker;
};

type RetainedRescanOutcome =
  | { status: "absent" }
  | { status: "incomparable" }
  | { status: "present"; relativePath: string; record: SnapshotFileRecord };

/**
 * Verifies a tracked-absent path remains absent with safe parent dirs.
 *
 * Called by `capture` and `rescanWorkspace`.
 */
export async function assertTrackedPathStillAbsent(
  options: Readonly<{ workspace: WorkspaceScope; relativePath: string }>,
): Promise<void> {
  const segments = validateRelativePathSegments(options.relativePath);
  let currentPath = options.workspace.cwd;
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
      const code = getErrnoCodeFromError(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return;
      }
      throw error;
    }
  }
  const leafPath = join(options.workspace.cwd, ...segments);
  try {
    await lstat(leafPath, { bigint: true });
    throw new Error("Tracked-absent path appeared concurrently during scan.");
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Checks one parent directory of a retained path for absence or safety. */
async function _inspectOneRetainedParent(
  options: Readonly<{
    workspace: WorkspaceScope;
    parentPath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"ready" | "absent" | "incomparable"> {
  let parentStats: BigIntStats;
  try {
    parentStats = await lstat(options.parentPath, { bigint: true });
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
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
      workspace: options.workspace,
      absolutePath: options.parentPath,
      identity,
    }) || (await options.nestedRepoChecker.isNestedRepo(options.parentPath));
  return isExcluded ? "incomparable" : "ready";
}

/** Walks retained parents, keeping absence distinct from excluded dirs. */
async function _inspectRetainedPathParents(
  options: Readonly<{
    workspace: WorkspaceScope;
    segments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"ready" | "absent" | "incomparable"> {
  let currentPath = options.workspace.cwd;
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const parentState = await _inspectOneRetainedParent({
      workspace: options.workspace,
      parentPath: currentPath,
      nestedRepoChecker: options.nestedRepoChecker,
    });
    if (parentState !== "ready") {
      return parentState;
    }
  }
  return "ready";
}

/** Classifies a retained leaf as eligible, absent, or incomparable. */
async function _inspectRetainedLeaf(
  options: Readonly<{ workspace: WorkspaceScope; absolutePath: string }>,
): Promise<"eligible" | "absent" | "incomparable"> {
  let leafStats: BigIntStats;
  try {
    leafStats = await lstat(options.absolutePath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return "absent";
    }
    throw error;
  }
  const identity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace: options.workspace,
      absolutePath: options.absolutePath,
      identity,
    }) ||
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
  options: Readonly<{
    workspace: WorkspaceScope;
    relativePath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"eligible" | "absent" | "incomparable"> {
  const segments = validateRelativePathSegments(options.relativePath);
  if (
    findLexicalExclusion({
      segments,
      isCaseInsensitive: options.workspace.isCaseInsensitive,
    }) !== undefined
  ) {
    return "incomparable";
  }
  const parentState = await _inspectRetainedPathParents({
    workspace: options.workspace,
    segments,
    nestedRepoChecker: options.nestedRepoChecker,
  });
  return parentState !== "ready"
    ? parentState
    : _inspectRetainedLeaf({
        workspace: options.workspace,
        absolutePath: join(options.workspace.cwd, ...segments),
      });
}

/** Finds live on-disk relative casing on case-insensitive filesystems. */
async function _findLiveRetainedRelativePath(
  options: Readonly<{ workspace: WorkspaceScope; relativePath: string }>,
): Promise<string> {
  const { workspace, relativePath } = options;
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
  const originalKey = makePathComparisonKeyFromRelativePath({
    relativePath,
    isCaseInsensitive: true,
  });
  const liveKey = makePathComparisonKeyFromRelativePath({
    relativePath: liveRelativePath,
    isCaseInsensitive: true,
  });
  if (liveKey !== originalKey) {
    throw new Error("Retained file path target changed during rescan.");
  }
  return liveRelativePath;
}

/** Rescans one retained path that is absent from live enumeration results. */
async function _rescanRetainedOnlyPath(
  options: Readonly<RescanRetainedPathOptions>,
): Promise<RetainedRescanOutcome> {
  const state = await _inspectRetainedPathState({
    workspace: options.workspace,
    relativePath: options.relativePath,
    nestedRepoChecker: options.nestedRepoChecker,
  });
  if (state === "absent") {
    return { status: "absent" };
  }
  if (state === "incomparable") {
    return { status: "incomparable" };
  }
  const liveRelativePath = await _findLiveRetainedRelativePath({
    workspace: options.workspace,
    relativePath: options.relativePath,
  });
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
  options: Readonly<{
    workspace: WorkspaceScope;
    enumeration: WorkspaceEnumerationDetail;
  }>,
): Promise<{ snapshot: WorkspaceSnapshot; enumeratedKeys: Set<string> }> {
  const { workspace, enumeration } = options;
  const snapshot: WorkspaceSnapshot = {
    presentFiles: new Map(),
    absentPaths: new Set(),
    incomparablePaths: new Set(),
    totalBytes: 0,
  };
  const enumeratedKeys = new Set<string>();
  for (const relativePath of enumeration.paths) {
    enumeratedKeys.add(
      makePathComparisonKeyFromRelativePath({
        relativePath,
        isCaseInsensitive: workspace.isCaseInsensitive,
      }),
    );
    if (enumeration.absentPaths.has(relativePath)) {
      await assertTrackedPathStillAbsent({ workspace, relativePath });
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

/**
 * Re-enumerates and hashes the live workspace while retaining previously
 * observed paths so ignore-rule edits still register deletions.
 *
 * Called by `capture` inside `observe()` and `delta()`, and by planning scans.
 */
export async function rescanWorkspace(
  options: Readonly<{
    workspace: WorkspaceScope;
    retainedPaths: ReadonlySet<string>;
    gitEnv?: Record<string, string>;
  }>,
): Promise<WorkspaceRescanSnapshot> {
  const { workspace, retainedPaths, gitEnv } = options;
  await assertWorkspaceCwdIntact(workspace);
  const enumeration = await enumerateDetailed({ workspace, gitEnv });
  const { snapshot, enumeratedKeys } = await _rescanEnumeratedPaths({
    workspace,
    enumeration,
  });
  const seenKeys = new Set<string>(enumeratedKeys);
  const retainedOnlyPaths = new Set<string>();
  let countedFileTotal = enumeration.paths.length;
  const nestedRepoChecker = createNestedRepoChecker(gitEnv);
  for (const retainedPath of retainedPaths) {
    const key = makePathComparisonKeyFromRelativePath({
      relativePath: retainedPath,
      isCaseInsensitive: workspace.isCaseInsensitive,
    });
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
      retainedOnlyPaths.add(outcome.relativePath);
    }
  }
  await assertWorkspaceCwdIntact(workspace);
  return {
    ...snapshot,
    omissions: { ...enumeration.omissions },
    retainedOnlyPaths,
  };
}
