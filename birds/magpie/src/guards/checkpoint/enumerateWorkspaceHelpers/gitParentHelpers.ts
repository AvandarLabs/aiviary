import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { getErrnoCodeFromError } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import {
  isProtectedWorkspacePathOrIdentity,
  type NestedRepoChecker,
} from "./enumeratePathHelpers.ts";

/** Cached filesystem classification of a Git parent prefix directory. */
export type CachedDirectoryState =
  | "directory"
  | "missing"
  | "regular-file"
  | "protected"
  | "nested-repo";

/** Outcome of walking parent prefixes for one Git-listed path. */
export type ParentWalkOutcome =
  | { status: "ready" }
  | { status: "tracked-absent" }
  | { status: "omitted"; kind: "protected" | "nested-repo"; key: string };

/** Options for inspecting one parent directory prefix with caching. */
export type InspectGitParentOptions = {
  workspace: WorkspaceScope;
  prefix: string;
  nestedRepoChecker: NestedRepoChecker;
  directoryStateCache: ReadonlyMap<string, CachedDirectoryState>;
};

/** Options for walking every parent directory of one Git-listed entry. */
export type WalkGitParentsOptions = {
  workspace: WorkspaceScope;
  segments: readonly string[];
  isTracked: boolean;
  nestedRepoChecker: NestedRepoChecker;
  getCachedDirectoryState: (prefix: string) => Promise<CachedDirectoryState>;
};

/** Classifies a verified real directory as ordinary, protected, or nested. */
async function _classifyRealParentDirectory(
  options: Readonly<{
    workspace: WorkspaceScope;
    absolutePath: string;
    stats: BigIntStats;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"directory" | "protected" | "nested-repo"> {
  const identity: FileIdentity = {
    dev: options.stats.dev,
    ino: options.stats.ino,
  };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace: options.workspace,
      absolutePath: options.absolutePath,
      identity,
    })
  ) {
    return "protected";
  }
  const isNested = await options.nestedRepoChecker.isNestedRepo(
    options.absolutePath,
  );
  return isNested ? "nested-repo" : "directory";
}

/**
 * Inspects one parent directory prefix and returns its safety state.
 *
 * Called by `enumerateGitWorkspace` via its cached parent reader.
 */
export async function inspectGitParentPrefix(
  options: Readonly<InspectGitParentOptions>,
): Promise<CachedDirectoryState> {
  const cached = options.directoryStateCache.get(options.prefix);
  if (cached !== undefined) {
    return cached;
  }
  const absolutePath = join(
    options.workspace.cwd,
    ...options.prefix.split("/"),
  );
  let stats: BigIntStats;
  try {
    stats = await lstat(absolutePath, { bigint: true });
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    throw new Error("Failed to inspect workspace parent directory.", {
      cause: error,
    });
  }
  if (stats.isSymbolicLink()) {
    throw new Error("Refused symlink parent traversal during enumeration.");
  }
  if (!stats.isDirectory()) {
    if (stats.isFile()) {
      return "regular-file";
    }
    throw new Error("Workspace parent path is not a regular directory.");
  }
  return _classifyRealParentDirectory({
    workspace: options.workspace,
    absolutePath,
    stats,
    nestedRepoChecker: options.nestedRepoChecker,
  });
}

/**
 * Walks every parent directory of `segments`, rejecting unsafe symlinks.
 *
 * Called by `enumerateGitWorkspace` for each listed path entry.
 */
export async function walkGitParents(
  options: Readonly<WalkGitParentsOptions>,
): Promise<ParentWalkOutcome> {
  let prefix = "";
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    prefix = prefix === "" ? segment : `${prefix}/${segment}`;
    const prefixState = await options.getCachedDirectoryState(prefix);
    if (prefixState === "protected" || prefixState === "nested-repo") {
      return { status: "omitted", kind: prefixState, key: prefix };
    }
    if (prefixState === "missing" || prefixState === "regular-file") {
      if (options.isTracked) {
        return { status: "tracked-absent" };
      }
      throw new Error("Untracked file parent disappeared during enumeration.");
    }
  }
  return { status: "ready" };
}
