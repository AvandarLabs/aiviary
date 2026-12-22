import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getErrnoCodeFromError } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import { inspectGitAdminRoot } from "../../safety/pathsGitHelpers/pathsGitHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
  isProtectedComponent,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_FILES,
  type OmissionKind,
} from "../checkpoint.types.ts";

/** Options for checking whether an entry falls under protected roots. */
export type ProtectedWorkspaceCheckOptions = {
  workspace: WorkspaceScope;
  absolutePath: string;
  identity?: FileIdentity;
};

/** Stateful omission counter deduplicating pruned subtree roots. */
export type OmissionTracker = {
  record: (kind: OmissionKind, dedupeKey?: string) => void;
  toRecord: () => Record<string, number>;
};

/** Stateful path collision tracker separating exact duplicates from aliases. */
export type PathCollisionTracker = {
  isDuplicateOrRecord: (relativePath: string) => boolean;
};

/** Cached nested-repository `.git` marker inspector for subdirectories. */
export type NestedRepoChecker = {
  isNestedRepo: (directoryPath: string) => Promise<boolean>;
};

/**
 * Verifies `workspace.cwd` still points to its original real directory.
 *
 * Called by `enumerateDetailed`, `capture`, and `rescanWorkspace`.
 */
export async function assertWorkspaceCwdIntact(
  workspace: Readonly<WorkspaceScope>,
): Promise<void> {
  const cwdStats = await lstat(workspace.cwd, { bigint: true });
  if (cwdStats.isSymbolicLink() || !cwdStats.isDirectory()) {
    throw new Error("Workspace root is no longer a real directory.");
  }
  const liveIdentity: FileIdentity = { dev: cwdStats.dev, ino: cwdStats.ino };
  if (
    !areIdentitiesEqual({ left: liveIdentity, right: workspace.cwdIdentity })
  ) {
    throw new Error("Workspace root identity changed unexpectedly.");
  }
  if ((await realpath(workspace.cwd)) !== workspace.cwd) {
    throw new Error("Workspace root canonical path drifted.");
  }
}

/**
 * Splits and validates a POSIX relative path, rejecting unsafe segments.
 *
 * Called by checkpoint enumeration, file capture, and rescan helpers.
 */
export function validateRelativePathSegments(relativePath: string): string[] {
  if (
    relativePath === "" ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/") ||
    isAbsolute(relativePath)
  ) {
    throw new Error("Encountered unsafe path during workspace enumeration.");
  }
  const segments = relativePath.split("/");
  const hasUnsafeSegment = segments.some((segment) => {
    return (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\\")
    );
  });
  if (hasUnsafeSegment) {
    throw new Error("Encountered unsafe relative segment during enumeration.");
  }
  return segments;
}

/**
 * Finds the outermost protected or `node_modules` exclusion in `segments`.
 *
 * Called by `enumerateGitWorkspace`, `validateGitListingStderr`, and rescan.
 */
export function findLexicalExclusion(
  options: Readonly<{
    segments: readonly string[];
    isCaseInsensitive: boolean;
  }>,
): { kind: "protected" | "node_modules"; key: string } | undefined {
  const matchIndex = options.segments.findIndex((segment) => {
    const normalized = options.isCaseInsensitive
      ? segment.toLowerCase()
      : segment;
    return (
      isProtectedComponent({
        component: segment,
        isCaseInsensitive: options.isCaseInsensitive,
      }) || normalized === "node_modules"
    );
  });
  if (matchIndex === -1) {
    return undefined;
  }
  const matchedSegment = options.segments[matchIndex];
  if (matchedSegment === undefined) {
    return undefined;
  }
  const kind = isProtectedComponent({
    component: matchedSegment,
    isCaseInsensitive: options.isCaseInsensitive,
  })
    ? "protected"
    : "node_modules";
  return {
    kind,
    key: options.segments.slice(0, matchIndex + 1).join("/"),
  };
}

/**
 * Checks whether an entry lies inside the configured bird home directory.
 *
 * Called by `isProtectedWorkspacePathOrIdentity` and `validateGitListingStderr`.
 */
export function isBirdHomePathOrIdentity(
  options: Readonly<ProtectedWorkspaceCheckOptions>,
): boolean {
  const { workspace, absolutePath, identity } = options;
  return (
    isPathWithin({
      parent: workspace.birdHome,
      child: absolutePath,
      isCaseInsensitive: workspace.isCaseInsensitive,
    }) ||
    areIdentitiesEqual({ left: identity, right: workspace.birdHomeIdentity })
  );
}

/**
 * Checks whether an entry lies inside bird home or Git metadata roots.
 *
 * Called by Git/plain enumeration and retained-path rescan helpers.
 */
export function isProtectedWorkspacePathOrIdentity(
  options: Readonly<ProtectedWorkspaceCheckOptions>,
): boolean {
  const { workspace, absolutePath, identity } = options;
  if (isBirdHomePathOrIdentity(options)) {
    return true;
  }
  if (workspace.git.status !== "repo") {
    return false;
  }
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const insideGitPaths =
    isPathWithin({
      parent: workspace.git.gitDir,
      child: absolutePath,
      isCaseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.git.gitCommonDir,
      child: absolutePath,
      isCaseInsensitive,
    });
  if (insideGitPaths) {
    return true;
  }
  return workspace.gitIdentities.some((gitIdentity) => {
    return areIdentitiesEqual({ left: identity, right: gitIdentity });
  });
}

/** Checks whether `directoryPath` contains a `.git` nested-repo marker. */
async function _hasDotGitMarker(directoryPath: string): Promise<boolean> {
  try {
    await lstat(join(directoryPath, ".git"));
    return true;
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw new Error("Failed to inspect directory for nested Git metadata.", {
      cause: error,
    });
  }
}

/**
 * Creates a cached nested-repository (`.git` or bare) directory checker.
 *
 * Called by `enumerateGitWorkspace`, `enumeratePlainWorkspace`, and rescan.
 */
export function createNestedRepoChecker(
  gitEnv?: Readonly<Record<string, string>>,
): NestedRepoChecker {
  const cache = new Map<string, boolean>();
  return {
    isNestedRepo: async (directoryPath) => {
      const cached = cache.get(directoryPath);
      if (cached !== undefined) {
        return cached;
      }
      if (await _hasDotGitMarker(directoryPath)) {
        cache.set(directoryPath, true);
        return true;
      }
      const adminStatus = await inspectGitAdminRoot(directoryPath, gitEnv);
      if (adminStatus.status === "inside") {
        cache.set(directoryPath, true);
        return true;
      }
      if (adminStatus.status === "indeterminate") {
        throw new Error(adminStatus.reason);
      }
      cache.set(directoryPath, false);
      return false;
    },
  };
}

/**
 * Creates an omission counter deduplicating pruned subtree roots.
 *
 * Called by `enumerateGitWorkspace`, `enumeratePlainWorkspace`, and tests.
 */
export function createOmissionTracker(): OmissionTracker {
  const omissions: Record<string, number> = {};
  const recordedSubtrees = new Set<string>();
  return {
    record: (kind, dedupeKey) => {
      if (dedupeKey !== undefined) {
        const fullKey = `${kind}:${dedupeKey}`;
        if (recordedSubtrees.has(fullKey)) {
          return;
        }
        recordedSubtrees.add(fullKey);
      }
      omissions[kind] = (omissions[kind] ?? 0) + 1;
    },
    toRecord: () => {
      return { ...omissions };
    },
  };
}

/**
 * Returns a normalized path comparison key respecting filesystem case rules.
 *
 * Called by collision tracking, stderr matching, and retained-path rescans.
 */
export function makePathComparisonKeyFromRelativePath(
  options: Readonly<{ relativePath: string; isCaseInsensitive: boolean }>,
): string {
  return options.isCaseInsensitive
    ? options.relativePath.toLowerCase()
    : options.relativePath;
}

/**
 * Creates a collision tracker that deduplicates exact repeats and throws on
 * case-insensitive path collisions.
 *
 * Called by `enumerateGitWorkspace` and `enumeratePlainWorkspace`.
 */
export function createPathCollisionTracker(
  isCaseInsensitive: boolean,
): PathCollisionTracker {
  const seenPathKeys = new Map<string, string>();
  return {
    isDuplicateOrRecord: (relativePath) => {
      const key = makePathComparisonKeyFromRelativePath({
        relativePath,
        isCaseInsensitive,
      });
      const existing = seenPathKeys.get(key);
      if (existing !== undefined) {
        if (existing === relativePath) {
          return true;
        }
        throw new Error(
          "Case-insensitive path collision detected during workspace enumeration.",
        );
      }
      seenPathKeys.set(key, relativePath);
      return false;
    },
  };
}

/**
 * Creates a bounded included-path collector enforcing the checkpoint file cap.
 *
 * Called by `enumerateGitWorkspace` and `enumeratePlainWorkspace`.
 */
export function createBoundedIncludedPaths(): {
  addPath: (relativePath: string) => void;
  toSortedArray: () => string[];
} {
  const includedPaths: string[] = [];
  return {
    addPath: (relativePath) => {
      if (includedPaths.length >= MAX_CHECKPOINT_FILES) {
        throw new Error(
          `Workspace exceeds maximum checkpoint file limit (${MAX_CHECKPOINT_FILES}).`,
        );
      }
      includedPaths.push(relativePath);
    },
    toSortedArray: () => {
      return [...includedPaths].sort();
    },
  };
}
