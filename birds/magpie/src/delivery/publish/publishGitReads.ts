import { listGitEntries, readGitText } from "../gitState/gitCommandHelpers.ts";
import {
  createWorkspacePathMapper,
  hashIndexEntries,
  repositoryPathsToWorkspacePaths,
} from "../gitState/gitStateHelpers.ts";
import { listEditedFiles } from "../gitState/hiddenChangeHelpers.ts";
import { readCommittedFiles } from "../handoff/readCommittedFiles.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import type { PublishContext } from "./publish.types.ts";

/** The checked-out branch and the commit of the new branch. */
export type BranchState = {
  /** Full name of the checked-out ref. It is missing while detached. */
  checkedOutRef: string | undefined;
  /** Commit of the new branch. It is missing until the branch exists. */
  branchHead: string | undefined;
};

/** What is staged now, split into the confirmed files and everything else. */
export type IndexState = {
  /** Paths with a staged version, relative to the workspace. */
  paths: ReadonlySet<string>;
  otherEntriesSha256: string;
};

/** Names the full ref of the new branch. */
export function buildBranchRef(
  context: Readonly<Pick<PublishContext, "handoff">>,
): string {
  return `refs/heads/${context.handoff.branch}`;
}

/** Lists the paths of the confirmed files. */
export function listConfirmedPaths(
  context: Readonly<Pick<PublishContext, "handoff">>,
): string[] {
  return context.handoff.files.map((file) => {
    return file.path;
  });
}

/** Reads what is checked out and where the new branch is. */
export async function readBranchState(
  context: Readonly<Pick<PublishContext, "topLevel" | "handoff">>,
): Promise<BranchState> {
  const { topLevel } = context;
  const [checkedOutRef, branchHead] = await Promise.all([
    readGitText({
      topLevel,
      gitArguments: ["symbolic-ref", "--quiet", "HEAD"],
    }),
    readGitText({
      topLevel,
      gitArguments: [
        "rev-parse",
        "--verify",
        "--quiet",
        `${buildBranchRef(context)}^{commit}`,
      ],
    }),
  ]);
  return { checkedOutRef, branchHead };
}

/** Reads the index, and hashes what does not belong to the confirmed files. */
export async function readIndexState(
  context: Readonly<PublishContext>,
): Promise<IndexState> {
  const { scope, topLevel } = context;
  const entries = await listGitEntries({
    scope,
    topLevel,
    gitArguments: ["ls-files", "-v", "--stage", "-z"],
  });
  const rows = entries.map((entry) => {
    return { entry, path: entry.slice(entry.indexOf("\t") + 1) };
  });
  const toWorkspacePath = await createWorkspacePathMapper({
    scope,
    topLevel,
    repositoryPaths: rows.map((row) => {
      return row.path;
    }),
  });
  const confirmedPaths = new Set(listConfirmedPaths(context));
  const otherRows = rows.filter((row) => {
    return !confirmedPaths.has(toWorkspacePath(row.path));
  });
  return {
    paths: new Set(
      rows.map((row) => {
        return toWorkspacePath(row.path);
      }),
    ),
    otherEntriesSha256: hashIndexEntries(
      otherRows.map((row) => {
        return row.entry;
      }),
    ),
  };
}

/** Lists the working files that differ from those of the final check run. */
export async function listChangedPaths(
  context: Readonly<PublishContext>,
): Promise<string[]> {
  const { scope, build } = context;
  const { buildId, savedTree } = build;
  if (savedTree === undefined) {
    throw new Error(`Build ${buildId} has not saved its files.`);
  }
  const files = await captureTreeState({ scope, retained: savedTree });
  return diffTreeStates({ before: savedTree, after: files }).map((change) => {
    return change.path;
  });
}

/**
 * Compares a commit with the confirmed one: its only parent and its files.
 *
 * `extra` and `missing` are relative to the confirmed files.
 */
export async function compareCommit(
  options: Readonly<{ context: PublishContext; sha: string }>,
): Promise<{ hasRightParent: boolean; extra: string[]; missing: string[] }> {
  const { context, sha } = options;
  const { scope, topLevel, handoff } = context;
  const parents = await readGitText({
    topLevel,
    gitArguments: ["rev-list", "--parents", "--max-count=1", sha, "--"],
  });
  const repositoryPaths = await listGitEntries({
    scope,
    topLevel,
    gitArguments: [
      "diff-tree",
      "-r",
      "-z",
      "--name-only",
      "--no-renames",
      handoff.head,
      sha,
      "--",
    ],
  });
  const paths = await repositoryPathsToWorkspacePaths({
    scope,
    topLevel,
    repositoryPaths,
  });
  const committedPathSet = new Set(paths);
  const confirmedPaths = listConfirmedPaths(context);
  const confirmedPathSet = new Set(confirmedPaths);
  return {
    hasRightParent: parents === `${sha} ${handoff.head}`,
    extra: paths.filter((path) => {
      return !confirmedPathSet.has(path);
    }),
    missing: confirmedPaths.filter((path) => {
      return !committedPathSet.has(path);
    }),
  };
}

/**
 * Lists the confirmed files that Git was only told about, with
 * `git add --intent-to-add`. A rejected commit leaves them behind.
 */
export async function listAnnouncedPaths(
  context: Readonly<PublishContext>,
): Promise<string[]> {
  const { scope, topLevel } = context;
  const repositoryPaths = await listGitEntries({
    scope,
    topLevel,
    gitArguments: ["diff-files", "--name-only", "--diff-filter=A", "-z"],
  });
  const announcedPaths = new Set(
    await repositoryPathsToWorkspacePaths({ scope, topLevel, repositoryPaths }),
  );
  return listConfirmedPaths(context).filter((path) => {
    return announcedPaths.has(path);
  });
}

/**
 * Lists the confirmed files that a commit does not hold as confirmed.
 *
 * A hook can change only what is committed, and leave the working file alone.
 * It can also take a file out of the commit. That deletes the file, so its
 * path is among the changes just like that of an edited one.
 */
export async function listUnconfirmedPaths(
  options: Readonly<{ context: PublishContext; sha: string }>,
): Promise<string[]> {
  const { context, sha } = options;
  const { scope, topLevel, env } = context;
  const { files, toWorkspacePath } = await readCommittedFiles({
    scope,
    topLevel,
    personEnv: env,
    head: sha,
  });
  const confirmedPaths = new Set(listConfirmedPaths(context));
  const committedPaths = new Set(
    files.map((file) => {
      return toWorkspacePath(file.path);
    }),
  );
  const misplacedPaths = context.handoff.files.flatMap(({ path, change }) => {
    const isExpected = change !== "deleted";
    return committedPaths.has(path) === isExpected ? [] : [path];
  });
  const rewrittenFiles = await listEditedFiles({
    topLevel,
    personEnv: env,
    files: files.filter((file) => {
      return confirmedPaths.has(toWorkspacePath(file.path));
    }),
  });
  const rewrittenPaths = rewrittenFiles.map((file) => {
    return toWorkspacePath(file.path);
  });
  return [...new Set([...misplacedPaths, ...rewrittenPaths])];
}
