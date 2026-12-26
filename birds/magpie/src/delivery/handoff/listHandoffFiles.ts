import { compareCodeUnits } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import {
  listGitEntries,
  type GitReadOptions,
} from "../gitState/gitCommandHelpers.ts";
import {
  createWorkspacePathMapper,
  toWorkspacePaths,
} from "../gitState/gitStateHelpers.ts";
import {
  listEditedFiles,
  type StoredFile,
} from "../gitState/hiddenChangeHelpers.ts";
import { createIgnoredPathChecker } from "../gitState/ignoredPathHelpers.ts";
import type {
  BuildRecord,
  GitPins,
  TreeFile,
  TreeState,
} from "../records/delivery.types.ts";
import { diffTreeStates } from "../treeState/treeStateHelpers.ts";
import type { HandoffFiles } from "./handoff.types.ts";

type ListHandoffFilesOptions = {
  scope: WorkspaceScope;
  env: Readonly<Record<string, string | undefined>>;
  build: Readonly<BuildRecord>;
  /** The files as they are now. */
  files: Readonly<TreeState>;
  /** Git as the person sees it now. */
  pins: Readonly<GitPins>;
};

/** The last commit and what differs from it. Paths fit the workspace. */
type CommitComparison = {
  committedPaths: ReadonlySet<string>;
  /** Files that a commit of the working files would change. */
  editedPaths: ReadonlySet<string>;
  /** Files whose staged version differs from the last commit. */
  stagedPaths: ReadonlySet<string>;
};

/** One entry of `git ls-tree -r`. */
const _TREE_ENTRY_PATTERN =
  /^(?<mode>[0-7]{6}) [a-z]+ (?<objectId>[0-9a-f]+)\t(?<path>.+)$/s;

/** Reads one file of a commit. */
function _parseTreeEntry(entry: string): StoredFile {
  const { mode, objectId, path } =
    _TREE_ENTRY_PATTERN.exec(entry)?.groups ?? {};
  if (mode === undefined || objectId === undefined || path === undefined) {
    throw new Error("Git ls-tree printed an unknown line.");
  }
  return { path, mode, objectId, isOptional: false };
}

/** Lists the files that are staged with another content than committed. */
async function _listStagedPaths(
  options: Readonly<GitReadOptions & { head: string }>,
): Promise<string[]> {
  const repositoryPaths = await listGitEntries({
    ...options,
    gitArguments: [
      "diff-index",
      "--cached",
      "--name-only",
      "--no-renames",
      "-z",
      options.head,
      "--",
    ],
  });
  return toWorkspacePaths({ ...options, repositoryPaths });
}

/** Lists the files of a commit, and how to name them in the workspace. */
async function _readCommittedFiles(
  options: Readonly<GitReadOptions & { head: string }>,
): Promise<{
  files: StoredFile[];
  toWorkspacePath: (repositoryPath: string) => string;
}> {
  const entries = await listGitEntries({
    ...options,
    gitArguments: ["ls-tree", "-r", "-z", "--full-tree", options.head],
  });
  const files = entries.map(_parseTreeEntry);
  const repositoryPaths = files.map((file) => {
    return file.path;
  });
  return {
    files,
    toWorkspacePath: await createWorkspacePathMapper({
      ...options,
      repositoryPaths,
    }),
  };
}

/**
 * Compares the reported files with the last commit by their content.
 *
 * `git status` also reports a file whose content is the same after the
 * conversion of line endings. A commit would not hold it.
 */
async function _compareWithCommit(
  options: Readonly<ListHandoffFilesOptions>,
): Promise<CommitComparison> {
  const { scope, env, pins } = options;
  const { head, dirtyPaths } = pins;
  const reportedPaths = new Set(dirtyPaths);
  if (scope.git.status !== "repo" || head === undefined) {
    return {
      committedPaths: new Set(),
      editedPaths: reportedPaths,
      stagedPaths: reportedPaths,
    };
  }
  const { topLevel } = scope.git;
  const readOptions = { scope, topLevel, personEnv: env, head };
  const { files, toWorkspacePath } = await _readCommittedFiles(readOptions);
  const committedPaths = new Set(
    files.map((file) => {
      return toWorkspacePath(file.path);
    }),
  );
  const editedFiles = await listEditedFiles({
    topLevel,
    personEnv: env,
    files: files.filter((file) => {
      return reportedPaths.has(toWorkspacePath(file.path));
    }),
  });
  const newPaths = dirtyPaths.filter((path) => {
    return !committedPaths.has(path);
  });
  const editedPaths = editedFiles.map((file) => {
    return toWorkspacePath(file.path);
  });
  return {
    committedPaths,
    editedPaths: new Set([...newPaths, ...editedPaths]),
    stagedPaths: new Set(await _listStagedPaths(readOptions)),
  };
}

/** Creates one file of the commit, compared with the last commit. */
function _createHandoffFile(
  options: Readonly<{
    path: string;
    file: TreeFile | undefined;
    isCommitted: boolean;
  }>,
): HandoffFiles["files"] {
  const { path, file, isCommitted } = options;
  if (file !== undefined) {
    const change = isCommitted ? "changed" : "added";
    return [{ path, change, sha256: file.sha256 }];
  }
  // A file that was never committed and is gone again leaves nothing behind.
  return isCommitted ? [{ path, change: "deleted" }] : [];
}

/**
 * Lists the uncommitted files that the commit would not hold.
 *
 * A file from the build that Git says nothing about is one that it ignores.
 */
function _listLeftOutPaths(
  options: Readonly<{
    pins: Readonly<GitPins>;
    comparison: Readonly<CommitComparison>;
    includedPaths: ReadonlySet<string>;
    /** Files that the build changed and that still exist. */
    presentPaths: readonly string[];
  }>,
): string[] {
  const { pins, comparison, includedPaths, presentPaths } = options;
  const { committedPaths, editedPaths, stagedPaths } = comparison;
  const uncommittedPaths = pins.dirtyPaths.filter((path) => {
    return (
      !includedPaths.has(path) &&
      (editedPaths.has(path) || stagedPaths.has(path))
    );
  });
  const ignoredPaths = presentPaths.filter((path) => {
    return !editedPaths.has(path) && !committedPaths.has(path);
  });
  return [...uncommittedPaths, ...ignoredPaths].sort(compareCodeUnits);
}

/**
 * Lists what a commit of the build's work would hold, and what stays behind.
 *
 * Only files that the build changed go in, and only if Git would commit a
 * difference for this person. Everything else that is uncommitted is left out,
 * also a file from the build that the person's Git ignores, and one that was
 * ignored before the build and shows up only because its rule is gone.
 *
 * `mixedPaths` also names a file whose uncommitted edits the build undid or
 * deleted, although the commit then shows nothing of it.
 */
export async function listHandoffFiles(
  options: Readonly<ListHandoffFilesOptions>,
): Promise<HandoffFiles> {
  const { build, files: after, pins } = options;
  const { buildId, startTree: before, startGit } = build;
  const { startIgnoredPaths = [] } = build;
  if (before === undefined) {
    throw new Error(`Build ${buildId} has not saved its first files.`);
  }
  const comparison = await _compareWithCommit(options);
  const filesByPath = new Map(
    after.files.map((file) => {
      return [file.path, file];
    }),
  );
  const changedPaths = diffTreeStates({ before, after }).map((change) => {
    return change.path;
  });
  const wasIgnored = createIgnoredPathChecker(startIgnoredPaths);
  const files = changedPaths.flatMap((path) => {
    const file = filesByPath.get(path);
    const isCommitted = comparison.committedPaths.has(path);
    return comparison.editedPaths.has(path) &&
      (isCommitted || !wasIgnored(path))
      ? _createHandoffFile({ path, file, isCommitted })
      : [];
  });
  const paths = files.map((file) => {
    return file.path;
  });
  const presentPaths = changedPaths.filter((path) => {
    return filesByPath.has(path);
  });
  const includedPaths = new Set(paths);
  const dirtyAtStart = new Set(startGit?.dirtyPaths);
  return {
    files,
    leftOutPaths: _listLeftOutPaths({
      pins,
      comparison,
      includedPaths,
      presentPaths,
    }),
    mixedPaths: changedPaths.filter((path) => {
      return dirtyAtStart.has(path);
    }),
  };
}
