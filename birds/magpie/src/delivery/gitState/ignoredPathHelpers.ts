import { posix } from "node:path";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { listGitEntries } from "./gitCommandHelpers.ts";
import { repositoryPathsToWorkspacePaths } from "./gitStateHelpers.ts";

/** Most ignored paths that a build saves one by one. */
const _MAX_IGNORED_PATHS = 10_000;

const _IGNORED_ENTRY_PREFIX = "! ";

/** A folder that contains the workspace, or the workspace itself. */
const _ENCLOSING_PATH_PATTERN = /^(?:\.|\.\.(?:\/\.\.)*)$/;

/**
 * Replaces the paths by their folders if there are more than `maxPaths`.
 *
 * A folder then also covers files that were never ignored, which only keeps
 * more files out of a commit.
 */
export function foldIgnoredPaths(
  options: Readonly<{ paths: readonly string[]; maxPaths: number }>,
): string[] {
  const { paths, maxPaths } = options;
  if (paths.length <= maxPaths) {
    return [...paths];
  }
  const foldedPaths = paths.map((path) => {
    const folder = posix.dirname(path);
    return folder === "." ? path : folder;
  });
  return Array.from(new Set(foldedPaths));
}

/**
 * Lists the files and folders that the project's own rules hide right now.
 *
 * No scan sees them. If the build changes those rules, it needs this list to
 * tell a person's private file from one that it made itself. The person's own
 * rules do not count here, because a scan sees what only they hide.
 */
export async function listIgnoredPaths(
  options: Readonly<{ scope: WorkspaceScope }>,
): Promise<string[]> {
  const { scope } = options;
  if (scope.git.status !== "repo") {
    return [];
  }
  const readOptions = { scope, topLevel: scope.git.topLevel };
  const entries = await listGitEntries({
    ...readOptions,
    gitArguments: [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
      "--no-renames",
      "--ignore-submodules=all",
    ],
  });
  const paths = await repositoryPathsToWorkspacePaths({
    ...readOptions,
    repositoryPaths: entries.flatMap((entry) => {
      return entry.startsWith(_IGNORED_ENTRY_PREFIX)
        ? [entry.slice(_IGNORED_ENTRY_PREFIX.length)]
        : [];
    }),
  });
  return foldIgnoredPaths({
    paths: paths.filter((path) => {
      return !path.startsWith("../") || _ENCLOSING_PATH_PATTERN.test(path);
    }),
    maxPaths: _MAX_IGNORED_PATHS,
  });
}

/** Creates a check whether a file is one of these paths or inside of one. */
export function createIgnoredPathChecker(
  ignoredPaths: readonly string[],
): (path: string) => boolean {
  const ignoredPathSet = new Set(ignoredPaths);
  const isAllIgnored = ignoredPaths.some((path) => {
    return _ENCLOSING_PATH_PATTERN.test(path);
  });
  return (path) => {
    return (
      isAllIgnored ||
      path.split("/").some((_segment, index, segments) => {
        return ignoredPathSet.has(segments.slice(0, index + 1).join("/"));
      })
    );
  };
}
