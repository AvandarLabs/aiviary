import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import {
  assertCapturedScopeIntact,
  compareCodeUnits,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { GitPins } from "../records/delivery.types.ts";
import { listGitEntries, readGitText } from "./gitCommandHelpers.ts";
import type { GitReadOptions } from "./gitCommandHelpers.ts";
import { listHiddenChanges } from "./hiddenChangeHelpers.ts";

const _BRANCH_REF_PREFIX = "refs/heads/";

/** A changed, conflicted, or untracked file in `git status --porcelain=v2`. */
const _STATUS_FILE_PATTERN =
  /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )(?<path>.+)$/s;

/** Runs one bounded command about `HEAD`, or returns `undefined` if missing. */
async function _readHeadLine(
  options: Readonly<GitReadOptions & { gitArguments: readonly string[] }>,
): Promise<string | undefined> {
  try {
    return await readGitText(options);
  } catch (error: unknown) {
    throw new Error("Git could not read HEAD.", { cause: error });
  }
}

/**
 * Reads the checked-out branch, or `undefined` while detached.
 *
 * It asks for the full ref, because `--short` answers `heads/main` as soon as a
 * tag is also called `main`.
 */
async function _readBranch(
  options: Readonly<GitReadOptions>,
): Promise<string | undefined> {
  const ref = await _readHeadLine({
    ...options,
    gitArguments: ["symbolic-ref", "--quiet", "HEAD"],
  });
  return ref?.startsWith(_BRANCH_REF_PREFIX) === true
    ? ref.slice(_BRANCH_REF_PREFIX.length)
    : ref;
}

/**
 * Hashes what is staged, without the timestamps that `git status` updates.
 *
 * It leaves out the tag that starts each entry, because hiding a file from
 * `git status` stages nothing.
 */
function _hashIndexEntries(indexEntries: readonly string[]): string {
  const hash = createHash("sha256");
  indexEntries.forEach((entry) => {
    hash.update(entry.slice("H ".length)).update("\0");
  });
  return hash.digest("hex");
}

/** Reads the path in one status line, relative to the repository root. */
function _getPathFromStatusEntry(entry: string): string {
  const path = _STATUS_FILE_PATTERN.exec(entry)?.groups?.["path"];
  if (path === undefined) {
    throw new Error("Git status printed an unknown line.");
  }
  return path;
}

/**
 * Lists what `git status` reports, relative to the repository root.
 *
 * Both names of a renamed file are listed, and a submodule with uncommitted
 * work even if a setting tells Git to ignore it.
 */
async function _listReportedChanges(
  options: Readonly<GitReadOptions>,
): Promise<string[]> {
  const entries = await listGitEntries({
    ...options,
    gitArguments: [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--ignore-submodules=none",
    ],
  });
  return entries
    .filter((entry) => {
      return !entry.startsWith("# ");
    })
    .map(_getPathFromStatusEntry);
}

/**
 * Sorts paths from the repository root and makes them relative to the workspace.
 *
 * A file outside the workspace starts with `../`, so that no uncommitted work
 * goes unreported. The workspace itself is `.`, if it replaced a tracked file.
 */
function _toWorkspacePaths(
  options: Readonly<GitReadOptions & { repositoryPaths: readonly string[] }>,
): string[] {
  const { scope, topLevel, repositoryPaths } = options;
  const paths = repositoryPaths.map((path) => {
    return relative(scope.cwd, join(topLevel, path)) || ".";
  });
  return Array.from(new Set(paths)).sort(compareCodeUnits);
}

/**
 * Reads the Git state that a build must not move, plus the uncommitted files.
 *
 * Returns `undefined` for a folder without Git. It changes nothing, not even
 * the timestamps in the index. `branch` is missing while detached, and `head`
 * before the first commit.
 */
export async function readGitPins(
  options: Readonly<{ scope: WorkspaceScope; gitEnv?: Record<string, string> }>,
): Promise<GitPins | undefined> {
  const { scope, gitEnv } = options;
  const { git } = scope;
  if (git.status === "error") {
    throw new Error(git.reason);
  }
  await assertCapturedScopeIntact({
    workspace: scope,
    sourceMode: git.status === "repo" ? "git" : "plain",
    gitEnv,
  });
  if (git.status === "none") {
    return undefined;
  }
  const readOptions = { scope, topLevel: git.topLevel, gitEnv };
  const [branch, head, indexEntries, reportedPaths] = await Promise.all([
    _readBranch(readOptions),
    _readHeadLine({
      ...readOptions,
      gitArguments: ["rev-parse", "--verify", "--quiet", "HEAD"],
    }),
    listGitEntries({
      ...readOptions,
      gitArguments: ["ls-files", "-v", "--stage", "-z"],
    }),
    _listReportedChanges(readOptions),
  ]);
  const hiddenPaths = await listHiddenChanges({ ...readOptions, indexEntries });
  return {
    ...(branch === undefined ? {} : { branch }),
    ...(head === undefined ? {} : { head }),
    indexSha256: _hashIndexEntries(indexEntries),
    dirtyPaths: _toWorkspacePaths({
      ...readOptions,
      repositoryPaths: [...reportedPaths, ...hiddenPaths],
    }),
  };
}

/**
 * Names the first Git state that moved: the branch, the commit, or the index.
 *
 * Uncommitted files are not compared, because a build is meant to change files.
 */
export function findGitDrift(
  options: Readonly<{ before: GitPins; after: GitPins }>,
): "branch" | "HEAD" | "index" | undefined {
  const { before, after } = options;
  if (before.branch !== after.branch) {
    return "branch";
  }
  if (before.head !== after.head) {
    return "HEAD";
  }
  return before.indexSha256 === after.indexSha256 ? undefined : "index";
}
