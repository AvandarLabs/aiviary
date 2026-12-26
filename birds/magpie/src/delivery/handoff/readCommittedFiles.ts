import {
  listGitEntries,
  type GitReadOptions,
} from "../gitState/gitCommandHelpers.ts";
import { createWorkspacePathMapper } from "../gitState/gitStateHelpers/gitStateHelpers.ts";
import type { StoredFile } from "../gitState/hiddenChangeHelpers.ts";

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

/** Lists the files of a commit, and how to name them in the workspace. */
export async function readCommittedFiles(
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
