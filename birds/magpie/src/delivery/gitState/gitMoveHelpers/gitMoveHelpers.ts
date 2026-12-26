import type { GitPins } from "../../records/delivery.types.ts";
import { findGitDrift } from "../gitStateHelpers/gitStateHelpers.ts";

/** What moved in Git while a build was stopped, and how to put it back. */
export type GitMove = { problem: string; fix: string };

const _SHORT_COMMIT_LENGTH = 12;

/** Only the hash of the index is saved, so this cannot name the files. */
const _INDEX_FIX =
  "Unstage what you staged since then with `git reset -- <file>`, and stage again what you unstaged.";

/** Quotes a branch name for a command, unless it is plain. */
function _quoteForShell(name: string): string {
  return /^[\w./@+-]+$/.test(name)
    ? name
    : `'${name.replaceAll("'", `'\\''`)}'`;
}

/** Shortens a commit's hash for a person. */
export function buildShortCommit(sha: string): string {
  return sha.slice(0, _SHORT_COMMIT_LENGTH);
}

/** Names a commit for a person. */
function _formatCommit(head: string | undefined): string {
  return head === undefined ? "no commit" : buildShortCommit(head);
}

/** Describes another checked-out branch. */
function _describeBranchMove(
  options: Readonly<{ before: GitPins; after: GitPins }>,
): GitMove {
  const { before, after } = options;
  const [oldName, newName] = [before, after].map((pins) => {
    return pins.branch ?? "a detached HEAD";
  });
  const target =
    before.branch === undefined
      ? `--detach ${before.head ?? "HEAD"}`
      : _quoteForShell(before.branch);
  return {
    problem: `The checked-out branch changed from ${oldName} to ${newName}.`,
    fix: `Go back with \`git switch ${target}\`.`,
  };
}

/** Describes a commit, or any other move of the same branch. */
function _describeHeadMove(
  options: Readonly<{ before: GitPins; after: GitPins }>,
): GitMove {
  const { before, after } = options;
  const command =
    before.head === undefined
      ? "git update-ref -d HEAD"
      : `git reset --soft ${before.head}`;
  const fix = `Go back with \`${command}\`, which keeps your files.`;
  return {
    problem: `HEAD moved from ${_formatCommit(before.head)} to ${_formatCommit(after.head)}.`,
    fix:
      before.indexSha256 === after.indexSha256 ? fix : `${fix} ${_INDEX_FIX}`,
  };
}

/**
 * Finds a branch, commit, or index that moved since a build started.
 *
 * The commands in `fix` lose no uncommitted work.
 */
export function findGitMove(
  options: Readonly<{ before: GitPins; after: GitPins | undefined }>,
): GitMove | undefined {
  const { before, after } = options;
  if (after === undefined) {
    return {
      problem: "This folder is no longer a Git repository.",
      fix: "Put its .git folder back.",
    };
  }
  switch (findGitDrift({ before, after })) {
    case "branch":
      return _describeBranchMove({ before, after });
    case "HEAD":
      return _describeHeadMove({ before, after });
    case "index":
      return { problem: "The staged files changed.", fix: _INDEX_FIX };
    case undefined:
      return undefined;
  }
}
