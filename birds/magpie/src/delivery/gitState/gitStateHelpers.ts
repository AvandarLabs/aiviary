import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { createOmissionTracker } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { validateGitListingStderr } from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitStderrHelpers.ts";
import {
  decodeStrictUtf8Bytes,
  makeSanitizedGitEnvironment,
  runBoundedGitNulCommand,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";
import {
  assertCapturedScopeIntact,
  compareCodeUnits,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { GitPins } from "../records/delivery.types.ts";

const _execFileAsync = promisify(execFile);

const _HEAD_TIMEOUT_MS = 5_000;
const _HEAD_MAX_BUFFER_BYTES = 64 * 1024;
const _BRANCH_REF_PREFIX = "refs/heads/";

/** A changed, conflicted, or untracked file in `git status --porcelain=v2`. */
const _STATUS_FILE_PATTERN =
  /^(?:1 (?:[^ ]+ ){7}|u (?:[^ ]+ ){9}|\? )(?<path>.+)$/s;

/**
 * A line in which Git says that it could not read a folder or file.
 *
 * Git prints a tracked file that it skipped as `<path>: <system message>`, with
 * no prefix. The messages listed here are those of a path that does exist.
 */
const _FAILED_READ_PATTERN =
  /^warning: (?:could not open directory|unable to access) '|: (?:Permission denied|Operation not permitted|Input\/output error|Stale (?:NFS )?file handle)$/;

type GitReadOptions = {
  scope: WorkspaceScope;
  /** Root of the repository, which can lie above the workspace. */
  topLevel: string;
  gitEnv?: Record<string, string>;
};

/** Tells Git's quiet "no such ref" answer apart from a real failure. */
function _isMissingRefError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 1 &&
    "stderr" in error &&
    String(error.stderr) === ""
  );
}

/** Runs one bounded command about `HEAD`, or returns `undefined` if missing. */
async function _readHeadLine(
  options: Readonly<GitReadOptions & { gitArguments: readonly string[] }>,
): Promise<string | undefined> {
  try {
    const { stdout } = await _execFileAsync(
      "git",
      ["--no-optional-locks", ...options.gitArguments],
      {
        cwd: options.topLevel,
        env: makeSanitizedGitEnvironment(options.gitEnv),
        timeout: _HEAD_TIMEOUT_MS,
        maxBuffer: _HEAD_MAX_BUFFER_BYTES,
        encoding: "buffer",
      },
    );
    return decodeStrictUtf8Bytes(stdout).replace(/\n$/, "");
  } catch (error: unknown) {
    if (_isMissingRefError(error)) {
      return undefined;
    }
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

/** Refuses a listing that Git could not complete, and quotes what it said. */
function _createIncompleteListingError(
  options: Readonly<{ topLevel: string; warningLine: string; cause: unknown }>,
): Error & { fix: string } {
  const { topLevel, warningLine, cause } = options;
  const reason = warningLine.replace(/^warning: /, "");
  return Object.assign(
    new Error(
      `Git could not read everything in the repository ${topLevel}: ${reason}`,
      { cause },
    ),
    {
      fix: "Magpie lists the uncommitted files of the whole repository, also outside the workspace. Make this path readable, or add it to .gitignore if Git does not track it.",
    },
  );
}

/**
 * Refuses a listing that skipped anything except paths that no scan covers.
 *
 * Other messages leave the listing complete, so they are ignored. `git status`
 * also warns about `.gitattributes`, and passes on what a clean filter prints.
 * Each line is checked alone, so that the error quotes the one that matters.
 */
async function _assertCompleteListing(
  options: Readonly<GitReadOptions & { stderr: string }>,
): Promise<void> {
  const { scope, topLevel, stderr } = options;
  const failedReadLines = stderr.split(/\r?\n/).filter((line) => {
    return _FAILED_READ_PATTERN.test(line);
  });
  for (const warningLine of failedReadLines) {
    try {
      await validateGitListingStderr({
        workspace: scope,
        stderrText: warningLine,
        omissionTracker: createOmissionTracker(),
      });
    } catch (error: unknown) {
      throw _createIncompleteListingError({
        topLevel,
        warningLine,
        cause: error,
      });
    }
  }
}

/** Runs one listing over the whole repository and refuses an incomplete one. */
async function _listGitEntries(
  options: Readonly<GitReadOptions & { gitArguments: readonly string[] }>,
): Promise<string[]> {
  const { entries, stderr } = await runBoundedGitNulCommand({
    cwd: options.topLevel,
    gitArguments: options.gitArguments,
    baseEnv: options.gitEnv,
  });
  await _assertCompleteListing({ ...options, stderr });
  return entries;
}

/** Hashes what is staged, without the timestamps that `git status` updates. */
async function _hashIndex(options: Readonly<GitReadOptions>): Promise<string> {
  const entries = await _listGitEntries({
    ...options,
    gitArguments: ["ls-files", "--stage", "-z"],
  });
  const hash = createHash("sha256");
  entries.forEach((entry) => {
    hash.update(entry).update("\0");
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
 * Lists the files with uncommitted changes, relative to the workspace.
 *
 * Both names of a renamed file are listed. A file outside the workspace is
 * listed too, starting with `../`, so that no uncommitted work goes unreported.
 * The workspace itself is `.`, if it replaced a tracked file.
 */
async function _listDirtyPaths(
  options: Readonly<GitReadOptions>,
): Promise<string[]> {
  const { scope, topLevel } = options;
  const entries = await _listGitEntries({
    ...options,
    gitArguments: [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ],
  });
  const paths = entries
    .filter((entry) => {
      return !entry.startsWith("# ");
    })
    .map((entry) => {
      const absolutePath = join(topLevel, _getPathFromStatusEntry(entry));
      return relative(scope.cwd, absolutePath) || ".";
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
  const [branch, head, indexSha256, dirtyPaths] = await Promise.all([
    _readBranch(readOptions),
    _readHeadLine({
      ...readOptions,
      gitArguments: ["rev-parse", "--verify", "--quiet", "HEAD"],
    }),
    _hashIndex(readOptions),
    _listDirtyPaths(readOptions),
  ]);
  return {
    ...(branch === undefined ? {} : { branch }),
    ...(head === undefined ? {} : { head }),
    indexSha256,
    dirtyPaths,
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
