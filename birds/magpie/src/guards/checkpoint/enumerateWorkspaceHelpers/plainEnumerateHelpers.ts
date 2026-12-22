import type { BigIntStats } from "node:fs";
import type { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isProtectedComponent } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import type {
  OmissionKind,
  PlainWalkIo,
  WorkspaceEnumerationDetail,
} from "../checkpoint.types.ts";
import {
  createBoundedIncludedPaths,
  createNestedRepoChecker,
  createOmissionTracker,
  createPathCollisionTracker,
  isProtectedWorkspacePathOrIdentity,
  type NestedRepoChecker,
  type OmissionTracker,
  type PathCollisionTracker,
} from "./enumeratePathHelpers.ts";
import {
  assertQueuedPlainDirectoryIntact,
  openPlainDirectory,
  readSortedDirectoryEntries,
  type PlainDirectoryQueueItem,
} from "./plainDirectoryIoHelpers.ts";

export { openPlainDirectory };

const _MAX_PLAIN_WALK_ENTRIES = 200_000;
const _MAX_PLAIN_WALK_DEPTH = 256;

type ClassifyPlainEntryOptions = {
  workspace: WorkspaceScope;
  relativePath: string;
  absolutePath: string;
  depth: number;
  stats: BigIntStats;
  nestedRepoChecker: NestedRepoChecker;
};

type InspectPlainEntryOptions = {
  workspace: WorkspaceScope;
  relativeDirectory: string;
  depth: number;
  entryName: string;
  nestedRepoChecker: NestedRepoChecker;
  lstatFunction: typeof lstat;
};

type PlainEntryOutcome =
  | { status: "included"; relativePath: string }
  | {
      status: "directory";
      relativeDirectory: string;
      depth: number;
      identity: FileIdentity;
    }
  | { status: "omitted"; kind: OmissionKind; dedupeKey?: string };

type PlainWalkContext = {
  workspace: WorkspaceScope;
  omissionTracker: OmissionTracker;
  collisionTracker: PathCollisionTracker;
  nestedRepoChecker: NestedRepoChecker;
  lstatFunction: typeof lstat;
  onEnqueueDirectory: (item: Readonly<PlainDirectoryQueueItem>) => void;
  onIncludePath: (relativePath: string) => void;
};

/** Validates one directory entry name returned by `opendir`. */
function _assertSafeEntryName(entryName: string): void {
  if (
    entryName === "" ||
    entryName === "." ||
    entryName === ".." ||
    entryName.includes("\0") ||
    entryName.includes("/") ||
    entryName.includes("\\")
  ) {
    throw new Error("Encountered unsafe directory entry name during walk.");
  }
}

/** Checks lexical name exclusions for one entry in a plain-folder walk. */
function _findPlainEntryNameExclusion(
  options: Readonly<{ entryName: string; isCaseInsensitive: boolean }>,
): "protected" | "node_modules" | undefined {
  if (
    isProtectedComponent({
      component: options.entryName,
      isCaseInsensitive: options.isCaseInsensitive,
    })
  ) {
    return "protected";
  }
  const normalized = options.isCaseInsensitive
    ? options.entryName.toLowerCase()
    : options.entryName;
  return normalized === "node_modules" ? "node_modules" : undefined;
}

/** Classifies a plain-folder subdirectory as nested-repo or traversable. */
async function _classifyPlainDirectory(
  options: Readonly<ClassifyPlainEntryOptions>,
): Promise<PlainEntryOutcome> {
  if (await options.nestedRepoChecker.isNestedRepo(options.absolutePath)) {
    return {
      status: "omitted",
      kind: "nested-repo",
      dedupeKey: options.relativePath,
    };
  }
  if (options.depth + 1 > _MAX_PLAIN_WALK_DEPTH) {
    throw new Error("Plain directory walk exceeded maximum nesting depth.");
  }
  return {
    status: "directory",
    relativeDirectory: options.relativePath,
    depth: options.depth + 1,
    identity: { dev: options.stats.dev, ino: options.stats.ino },
  };
}

/** Classifies a plain-folder entry from its live `lstat` metadata. */
async function _classifyPlainEntryStats(
  options: Readonly<ClassifyPlainEntryOptions>,
): Promise<PlainEntryOutcome> {
  const { workspace, relativePath, absolutePath, stats } = options;
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({ workspace, absolutePath, identity })
  ) {
    return { status: "omitted", kind: "protected", dedupeKey: relativePath };
  }
  if (stats.isSymbolicLink()) {
    return { status: "omitted", kind: "symlink" };
  }
  if (stats.isDirectory()) {
    return _classifyPlainDirectory(options);
  }
  if (!stats.isFile()) {
    return { status: "omitted", kind: "special" };
  }
  return stats.nlink > 1n
    ? { status: "omitted", kind: "hardlink" }
    : { status: "included", relativePath };
}

/** Inspects one directory entry inside a confirmed plain-folder walk. */
async function _inspectPlainWalkEntry(
  options: Readonly<InspectPlainEntryOptions>,
): Promise<PlainEntryOutcome> {
  _assertSafeEntryName(options.entryName);
  const relativePath =
    options.relativeDirectory === ""
      ? options.entryName
      : `${options.relativeDirectory}/${options.entryName}`;
  const nameExclusion = _findPlainEntryNameExclusion({
    entryName: options.entryName,
    isCaseInsensitive: options.workspace.isCaseInsensitive,
  });
  if (nameExclusion !== undefined) {
    return { status: "omitted", kind: nameExclusion, dedupeKey: relativePath };
  }
  const absolutePath = join(options.workspace.cwd, ...relativePath.split("/"));
  const stats = await options.lstatFunction(absolutePath, { bigint: true });
  return _classifyPlainEntryStats({
    workspace: options.workspace,
    relativePath,
    absolutePath,
    depth: options.depth,
    stats,
    nestedRepoChecker: options.nestedRepoChecker,
  });
}

/** Processes sorted entry names for one plain-folder directory. */
async function _applyPlainDirectoryEntries(
  options: Readonly<{
    context: PlainWalkContext;
    queueEntry: PlainDirectoryQueueItem;
    entryNames: readonly string[];
  }>,
): Promise<void> {
  const { context, queueEntry, entryNames } = options;
  for (const entryName of entryNames) {
    const outcome = await _inspectPlainWalkEntry({
      workspace: context.workspace,
      relativeDirectory: queueEntry.relativeDirectory,
      depth: queueEntry.depth,
      entryName,
      nestedRepoChecker: context.nestedRepoChecker,
      lstatFunction: context.lstatFunction,
    });
    if (outcome.status === "omitted") {
      context.omissionTracker.record(outcome.kind, outcome.dedupeKey);
    } else if (outcome.status === "directory") {
      if (
        !context.collisionTracker.isDuplicateOrRecord(outcome.relativeDirectory)
      ) {
        context.onEnqueueDirectory({
          relativeDirectory: outcome.relativeDirectory,
          depth: outcome.depth,
          identity: outcome.identity,
        });
      }
    } else if (
      !context.collisionTracker.isDuplicateOrRecord(outcome.relativePath)
    ) {
      context.onIncludePath(outcome.relativePath);
    }
  }
}

/** Creates a bounded plain-folder walker collector and directory queue. */
function _createPlainWalkCollector(
  options: Readonly<{
    workspace: WorkspaceScope;
    lstatFunction: typeof lstat;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): {
  context: PlainWalkContext;
  directoryQueue: PlainDirectoryQueueItem[];
  getResult: () => WorkspaceEnumerationDetail;
} {
  const includedPaths = createBoundedIncludedPaths();
  const omissionTracker = createOmissionTracker();
  const collisionTracker = createPathCollisionTracker(
    options.workspace.isCaseInsensitive,
  );
  const nestedRepoChecker = createNestedRepoChecker(options.gitEnv);
  const directoryQueue: PlainDirectoryQueueItem[] = [
    {
      relativeDirectory: "",
      depth: 0,
      identity: options.workspace.cwdIdentity,
    },
  ];
  const context: PlainWalkContext = {
    workspace: options.workspace,
    omissionTracker,
    collisionTracker,
    nestedRepoChecker,
    lstatFunction: options.lstatFunction,
    onEnqueueDirectory: (item) => {
      directoryQueue.push({ ...item });
    },
    onIncludePath: (relativePath) => {
      includedPaths.addPath(relativePath);
    },
  };
  return {
    context,
    directoryQueue,
    getResult: () => {
      return {
        sourceMode: "plain",
        paths: includedPaths.toSortedArray(),
        cachedPaths: new Set(),
        absentPaths: new Set(),
        omissions: omissionTracker.toRecord(),
      };
    },
  };
}

/**
 * Walks a confirmed non-repository directory using bounded `opendir`.
 *
 * Called by `enumerateDetailed` when Git discovery confirms no repository.
 */
export async function enumeratePlainWorkspace(
  options: Readonly<{
    workspace: WorkspaceScope;
    plainWalkIo: PlainWalkIo;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<WorkspaceEnumerationDetail> {
  const { workspace, plainWalkIo, gitEnv } = options;
  const collector = _createPlainWalkCollector({
    workspace,
    lstatFunction: plainWalkIo.lstat,
    gitEnv,
  });
  let visitedEntryCount = 0;
  while (collector.directoryQueue.length > 0) {
    const queueEntry = collector.directoryQueue.shift();
    if (queueEntry === undefined) {
      break;
    }
    const absoluteDirectory =
      queueEntry.relativeDirectory === ""
        ? workspace.cwd
        : join(workspace.cwd, ...queueEntry.relativeDirectory.split("/"));
    await assertQueuedPlainDirectoryIntact({
      workspace,
      queueEntry,
      absoluteDirectory,
      lstatFunction: plainWalkIo.lstat,
    });
    const entryNames = await readSortedDirectoryEntries({
      absoluteDirectory,
      remainingEntryBudget: _MAX_PLAIN_WALK_ENTRIES - visitedEntryCount,
      opendirFunction: plainWalkIo.opendir,
    });
    await assertQueuedPlainDirectoryIntact({
      workspace,
      queueEntry,
      absoluteDirectory,
      lstatFunction: plainWalkIo.lstat,
    });
    visitedEntryCount += entryNames.length;
    await _applyPlainDirectoryEntries({
      context: collector.context,
      queueEntry,
      entryNames,
    });
  }
  return collector.getResult();
}
