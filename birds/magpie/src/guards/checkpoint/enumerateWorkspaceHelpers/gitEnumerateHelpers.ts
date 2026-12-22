import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { getErrnoCodeFromError } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import type {
  OmissionKind,
  WorkspaceEnumerationDetail,
} from "../checkpoint.types.ts";
import {
  createBoundedIncludedPaths,
  createNestedRepoChecker,
  createOmissionTracker,
  createPathCollisionTracker,
  findLexicalExclusion,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
  type OmissionTracker,
  type PathCollisionTracker,
} from "./enumeratePathHelpers.ts";
import {
  inspectGitParentPrefix,
  walkGitParents,
  type CachedDirectoryState,
} from "./gitParentHelpers.ts";
import { validateGitListingStderr } from "./gitStderrHelpers.ts";
import { runBoundedGitNulCommand } from "./gitSubprocessHelpers.ts";

type GitLeafOmissionOptions = {
  workspace: WorkspaceScope;
  relativePath: string;
  absolutePath: string;
  stats: BigIntStats;
  nestedRepoChecker: NestedRepoChecker;
};

type InspectGitLeafOptions = {
  workspace: WorkspaceScope;
  relativePath: string;
  segments: readonly string[];
  isTracked: boolean;
  nestedRepoChecker: NestedRepoChecker;
};

type GitLeafOutcome =
  | { status: "present" }
  | { status: "absent" }
  | { status: "omitted"; kind: OmissionKind; dedupeKey?: string };

type GitEntryContext = {
  workspace: WorkspaceScope;
  cachedPaths: ReadonlySet<string>;
  gitlinkPaths: ReadonlySet<string>;
  omissionTracker: OmissionTracker;
  collisionTracker: PathCollisionTracker;
  nestedRepoChecker: NestedRepoChecker;
  getCachedDirectoryState: (prefix: string) => Promise<CachedDirectoryState>;
  onIncludePath: (relativePath: string, isAbsent: boolean) => void;
};

/** Parses `git ls-files -z --cached --stage` records into path sets. */
function _parseCachedStageRecords(records: readonly string[]): {
  cachedPaths: Set<string>;
  gitlinkPaths: Set<string>;
} {
  const cachedPaths = new Set<string>();
  const gitlinkPaths = new Set<string>();
  records.forEach((record) => {
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) {
      throw new Error("Malformed git ls-files --stage entry.");
    }
    const metadata = record.slice(0, tabIndex);
    const entryPath = record.slice(tabIndex + 1);
    cachedPaths.add(entryPath);
    if (metadata.startsWith("160000 ")) {
      gitlinkPaths.add(entryPath);
    }
  });
  return { cachedPaths, gitlinkPaths };
}

/** Finds the omission kind for an excluded Git leaf, or `undefined`. */
async function _findGitLeafOmission(
  options: Readonly<GitLeafOmissionOptions>,
): Promise<{ kind: OmissionKind; dedupeKey?: string } | undefined> {
  const { workspace, relativePath, absolutePath, stats } = options;
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({ workspace, absolutePath, identity })
  ) {
    return { kind: "protected", dedupeKey: relativePath };
  }
  if (stats.isSymbolicLink()) {
    return { kind: "symlink" };
  }
  if (stats.isDirectory()) {
    const isNested = await options.nestedRepoChecker.isNestedRepo(absolutePath);
    const kind: OmissionKind = isNested ? "nested-repo" : "special";
    return { kind, dedupeKey: relativePath };
  }
  if (!stats.isFile()) {
    return { kind: "special" };
  }
  return stats.nlink > 1n ? { kind: "hardlink" } : undefined;
}

/** Inspects a live Git leaf entry for inclusion, absence, or omission. */
async function _inspectGitLeafEntry(
  options: Readonly<InspectGitLeafOptions>,
): Promise<GitLeafOutcome> {
  const absolutePath = join(options.workspace.cwd, ...options.segments);
  let stats: BigIntStats;
  try {
    stats = await lstat(absolutePath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      if (options.isTracked) {
        return { status: "absent" };
      }
      throw new Error("Untracked workspace file disappeared during listing.");
    }
    throw new Error("Failed to inspect workspace file during enumeration.", {
      cause: error,
    });
  }
  const omission = await _findGitLeafOmission({
    workspace: options.workspace,
    relativePath: options.relativePath,
    absolutePath,
    stats,
    nestedRepoChecker: options.nestedRepoChecker,
  });
  return omission !== undefined
    ? { status: "omitted", ...omission }
    : { status: "present" };
}

/** Finalizes a Git leaf entry after parent and collision checks succeed. */
async function _finalizeGitLeafEntry(
  options: Readonly<{
    context: GitEntryContext;
    relativePath: string;
    segments: readonly string[];
    isTracked: boolean;
  }>,
): Promise<void> {
  const { context, relativePath, segments, isTracked } = options;
  const leafOutcome = await _inspectGitLeafEntry({
    workspace: context.workspace,
    relativePath,
    segments,
    isTracked,
    nestedRepoChecker: context.nestedRepoChecker,
  });
  if (leafOutcome.status === "omitted") {
    context.omissionTracker.record(leafOutcome.kind, leafOutcome.dedupeKey);
    return;
  }
  context.onIncludePath(relativePath, leafOutcome.status === "absent");
}

/** Evaluates one raw entry emitted by `git ls-files`. */
async function _evaluateGitListedEntry(
  options: Readonly<{ context: GitEntryContext; rawEntry: string }>,
): Promise<void> {
  const { context, rawEntry } = options;
  const hasTrailingSlash = rawEntry.endsWith("/");
  const relativePath = hasTrailingSlash ? rawEntry.slice(0, -1) : rawEntry;
  const segments = validateRelativePathSegments(relativePath);
  const lexicalExclusion = findLexicalExclusion({
    segments,
    isCaseInsensitive: context.workspace.isCaseInsensitive,
  });
  if (lexicalExclusion !== undefined) {
    context.omissionTracker.record(lexicalExclusion.kind, lexicalExclusion.key);
    return;
  }
  const isTracked = context.cachedPaths.has(relativePath);
  const parentOutcome = await walkGitParents({
    workspace: context.workspace,
    segments,
    isTracked,
    nestedRepoChecker: context.nestedRepoChecker,
    getCachedDirectoryState: context.getCachedDirectoryState,
  });
  if (parentOutcome.status === "omitted") {
    context.omissionTracker.record(parentOutcome.kind, parentOutcome.key);
    return;
  }
  if (hasTrailingSlash || context.gitlinkPaths.has(relativePath)) {
    context.omissionTracker.record("nested-repo", relativePath);
    return;
  }
  if (context.collisionTracker.isDuplicateOrRecord(relativePath)) {
    return;
  }
  if (parentOutcome.status === "tracked-absent") {
    context.onIncludePath(relativePath, true);
    return;
  }
  await _finalizeGitLeafEntry({ context, relativePath, segments, isTracked });
}

/** Runs the two bounded read-only Git listings needed for enumeration. */
async function _listGitWorkspacePaths(
  options: Readonly<{
    workspace: WorkspaceScope;
    gitEnv?: Record<string, string>;
  }>,
): Promise<{
  allRawEntries: string[];
  allRawStderr: string;
  cachedPaths: Set<string>;
  gitlinkPaths: Set<string>;
}> {
  const [allRawResult, cachedStageResult] = await Promise.all([
    runBoundedGitNulCommand({
      cwd: options.workspace.cwd,
      gitArguments: [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        ".",
      ],
      baseEnv: options.gitEnv,
    }),
    runBoundedGitNulCommand({
      cwd: options.workspace.cwd,
      gitArguments: ["ls-files", "-z", "--cached", "--stage", "--", "."],
      baseEnv: options.gitEnv,
    }),
  ]);
  if (cachedStageResult.stderr.trim() !== "") {
    throw new Error("Git cached index listing emitted unexpected warnings.");
  }
  const { cachedPaths, gitlinkPaths } = _parseCachedStageRecords(
    cachedStageResult.entries,
  );
  return {
    allRawEntries: allRawResult.entries,
    allRawStderr: allRawResult.stderr,
    cachedPaths,
    gitlinkPaths,
  };
}

/** Builds a bounded Git entry collector with cached parent lookups. */
function _createGitCollector(
  options: Readonly<{
    workspace: WorkspaceScope;
    cachedPaths: ReadonlySet<string>;
    gitlinkPaths: ReadonlySet<string>;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): {
  context: GitEntryContext;
  getResult: () => WorkspaceEnumerationDetail;
} {
  const includedPaths = createBoundedIncludedPaths();
  const absentPaths = new Set<string>();
  const omissionTracker = createOmissionTracker();
  const nestedRepoChecker = createNestedRepoChecker(options.gitEnv);
  const directoryStateCache = new Map<string, CachedDirectoryState>();
  return {
    context: {
      workspace: options.workspace,
      cachedPaths: options.cachedPaths,
      gitlinkPaths: options.gitlinkPaths,
      omissionTracker,
      collisionTracker: createPathCollisionTracker(
        options.workspace.isCaseInsensitive,
      ),
      nestedRepoChecker,
      getCachedDirectoryState: async (prefix) => {
        const state = await inspectGitParentPrefix({
          workspace: options.workspace,
          prefix,
          nestedRepoChecker,
          directoryStateCache,
        });
        directoryStateCache.set(prefix, state);
        return state;
      },
      onIncludePath: (relativePath, isAbsent) => {
        includedPaths.addPath(relativePath);
        if (isAbsent) {
          absentPaths.add(relativePath);
        }
      },
    },
    getResult: () => {
      return {
        sourceMode: "git",
        paths: includedPaths.toSortedArray(),
        cachedPaths: new Set(options.cachedPaths),
        absentPaths,
        omissions: omissionTracker.toRecord(),
      };
    },
  };
}

/**
 * Enumerates tracked and nonignored untracked paths in a Git repository.
 *
 * Called by `enumerateDetailed` when `workspace.git.status === "repo"`.
 */
export async function enumerateGitWorkspace(
  options: Readonly<{
    workspace: WorkspaceScope;
    gitEnv?: Record<string, string>;
  }>,
): Promise<WorkspaceEnumerationDetail> {
  const { allRawEntries, allRawStderr, cachedPaths, gitlinkPaths } =
    await _listGitWorkspacePaths(options);
  const collector = _createGitCollector({
    workspace: options.workspace,
    cachedPaths,
    gitlinkPaths,
    gitEnv: options.gitEnv,
  });
  await validateGitListingStderr({
    workspace: options.workspace,
    stderrText: allRawStderr,
    omissionTracker: collector.context.omissionTracker,
  });
  for (const rawEntry of allRawEntries) {
    await _evaluateGitListedEntry({ context: collector.context, rawEntry });
  }
  return collector.getResult();
}
