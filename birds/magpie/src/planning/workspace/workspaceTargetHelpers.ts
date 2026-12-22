import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  createNestedRepoChecker,
  createPathCollisionTracker,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";

/** Verifies one existing parent directory of a plan target is real and safe. */
async function _inspectOnePlanTargetParent(
  options: Readonly<{
    scope: WorkspaceScope;
    parentPath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"ready" | "missing"> {
  const { scope, parentPath, nestedRepoChecker } = options;
  let stats: BigIntStats;
  try {
    stats = await lstat(parentPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return "missing";
    }
    throw new Error("Plan target parent is inaccessible or invalid.", {
      cause: error,
    });
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Plan target parent must be a real directory.");
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: parentPath,
      identity,
    })
  ) {
    throw new Error("Plan target parent resides in a protected location.");
  }
  if (await nestedRepoChecker.isNestedRepo(parentPath)) {
    throw new Error("Plan target parent resides in a nested repository.");
  }
  if ((await realpath(parentPath)) !== parentPath) {
    throw new Error("Plan target parent canonical path drifted.");
  }
  return "ready";
}

/** Walks parent segments of a plan target, checking real safe ancestors. */
async function _walkPlanTargetParents(
  options: Readonly<{
    scope: WorkspaceScope;
    segments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"all-exist" | "missing-parent"> {
  let currentPath = options.scope.cwd;
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const state = await _inspectOnePlanTargetParent({
      scope: options.scope,
      parentPath: currentPath,
      nestedRepoChecker: options.nestedRepoChecker,
    });
    if (state === "missing") {
      return "missing-parent";
    }
  }
  return "all-exist";
}

/** Validates that a missing target path cannot collide with protected roots. */
function _assertMissingTargetSafe(
  options: Readonly<{ scope: WorkspaceScope; segments: readonly string[] }>,
): void {
  let currentPath = options.scope.cwd;
  options.segments.forEach((segment) => {
    currentPath = join(currentPath, segment);
    if (
      isProtectedWorkspacePathOrIdentity({
        workspace: options.scope,
        absolutePath: currentPath,
      })
    ) {
      throw new Error("Plan target resides inside a protected root.");
    }
  });
}

/** Verifies an existing leaf target is an eligible single-link regular file. */
async function _assertExistingTargetEligible(
  options: Readonly<{
    scope: WorkspaceScope;
    relativePath: string;
    leafPath: string;
    leafStats: BigIntStats;
    presentEligiblePaths: ReadonlySet<string>;
  }>,
): Promise<void> {
  const { scope, relativePath, leafPath, leafStats, presentEligiblePaths } =
    options;
  const leafIdentity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    leafStats.isSymbolicLink() ||
    !leafStats.isFile() ||
    leafStats.nlink !== 1n ||
    isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: leafPath,
      identity: leafIdentity,
    }) ||
    (await realpath(leafPath)) !== leafPath ||
    !presentEligiblePaths.has(relativePath)
  ) {
    throw new Error(`Ineligible existing plan target: ${relativePath}`);
  }
}

/** Validates one existing or new target file path against `scope`. */
async function _assertOnePlanTarget(
  options: Readonly<{
    scope: WorkspaceScope;
    relativePath: string;
    presentEligiblePaths: ReadonlySet<string>;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const { scope, relativePath, presentEligiblePaths, nestedRepoChecker } =
    options;
  if (!isSafePlanningRelativePath(relativePath)) {
    throw new Error(`Unsafe plan target path: ${relativePath}`);
  }
  const segments = validateRelativePathSegments(relativePath);
  const parentState = await _walkPlanTargetParents({
    scope,
    segments,
    nestedRepoChecker,
  });
  if (parentState === "missing-parent") {
    _assertMissingTargetSafe({ scope, segments });
    return;
  }
  const leafPath = join(scope.cwd, ...segments);
  let leafStats: BigIntStats;
  try {
    leafStats = await lstat(leafPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      _assertMissingTargetSafe({ scope, segments });
      return;
    }
    throw new Error("Failed to inspect plan target path.", { cause: error });
  }
  await _assertExistingTargetEligible({
    scope,
    relativePath,
    leafPath,
    leafStats,
    presentEligiblePaths,
  });
}

/** Validates every unique target path against enumerated eligible files. */
export async function validatePlanTargets(
  options: Readonly<{
    scope: WorkspaceScope;
    files: readonly string[];
    gitEnv?: Record<string, string>;
  }>,
): Promise<void> {
  const { scope, files, gitEnv } = options;
  const enumeration = await enumerateDetailed({ workspace: scope, gitEnv });
  const presentEligiblePaths = new Set<string>(
    enumeration.paths.filter((relativePath) => {
      return !enumeration.absentPaths.has(relativePath);
    }),
  );
  const nestedRepoChecker = createNestedRepoChecker(gitEnv);
  const collisionTracker = createPathCollisionTracker(scope.isCaseInsensitive);
  for (const relativePath of files) {
    if (collisionTracker.isDuplicateOrRecord(relativePath)) {
      continue;
    }
    await _assertOnePlanTarget({
      scope,
      relativePath,
      presentEligiblePaths,
      nestedRepoChecker,
    });
  }
}
