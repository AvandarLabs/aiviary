import type { BigIntStats, OpenDirOptions } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { discoverGitRoots, isProtectedComponent } from "../safety/paths.ts";
import { getErrnoCode } from "../safety/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../safety/pathsResolverHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_FILES,
  type EnumerationResult,
  type OmissionKind,
  type PlainDirectoryHandle,
  type PlainOpenDirOptions,
  type PlainWalkIo,
  type WorkspaceEnumerationDetail,
} from "./checkpoint.types.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  createOmissionTracker,
  createPathCollisionTracker,
  decodeStrictUtf8Bytes,
  findLexicalExclusion,
  isProtectedWorkspacePathOrIdentity,
  runBoundedGitNulCommand,
  validateGitListingStderr,
  validateRelativePathSegments,
  type NestedRepoChecker,
  type OmissionTracker,
  type PathCollisionTracker,
} from "./enumerateHelpers.ts";
import { assertSafeParentChain } from "./fileCaptureHelpers.ts";

const _MAX_PLAIN_WALK_ENTRIES = 200_000;
const _MAX_PLAIN_WALK_DEPTH = 256;

type CachedDirectoryState =
  | "directory"
  | "missing"
  | "regular-file"
  | "protected"
  | "nested-repo";

type ParentWalkOutcome =
  | { status: "ready" }
  | { status: "tracked-absent" }
  | { status: "omitted"; kind: "protected" | "nested-repo"; key: string };

type GitLeafOmissionOptions = {
  workspace: Readonly<Workspace>;
  relativePath: string;
  absolutePath: string;
  stats: BigIntStats;
  nestedRepoChecker: NestedRepoChecker;
};

type InspectGitParentOptions = {
  workspace: Readonly<Workspace>;
  prefix: string;
  nestedRepoChecker: NestedRepoChecker;
  directoryStateCache: ReadonlyMap<string, CachedDirectoryState>;
};

type WalkGitParentsOptions = {
  workspace: Readonly<Workspace>;
  segments: readonly string[];
  isTracked: boolean;
  nestedRepoChecker: NestedRepoChecker;
  getCachedDirectoryState: (prefix: string) => Promise<CachedDirectoryState>;
};

type InspectGitLeafOptions = {
  workspace: Readonly<Workspace>;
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
  workspace: Readonly<Workspace>;
  cachedPaths: ReadonlySet<string>;
  gitlinkPaths: ReadonlySet<string>;
  omissionTracker: OmissionTracker;
  collisionTracker: PathCollisionTracker;
  nestedRepoChecker: NestedRepoChecker;
  getCachedDirectoryState: (prefix: string) => Promise<CachedDirectoryState>;
  onIncludePath: (relativePath: string, isAbsent: boolean) => void;
};

type ClassifyPlainEntryOptions = {
  workspace: Readonly<Workspace>;
  relativePath: string;
  absolutePath: string;
  depth: number;
  stats: BigIntStats;
  nestedRepoChecker: NestedRepoChecker;
};

type InspectPlainEntryOptions = {
  workspace: Readonly<Workspace>;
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

type PlainDirectoryQueueItem = {
  relativeDirectory: string;
  depth: number;
  identity: FileIdentity;
};

type PlainWalkContext = {
  workspace: Readonly<Workspace>;
  omissionTracker: OmissionTracker;
  collisionTracker: PathCollisionTracker;
  nestedRepoChecker: NestedRepoChecker;
  lstatFunction: typeof lstat;
  onEnqueueDirectory: (item: Readonly<PlainDirectoryQueueItem>) => void;
  onIncludePath: (relativePath: string) => void;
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

/** Classifies a verified real directory as ordinary, protected, or nested. */
async function _classifyRealParentDirectory(
  workspace: Readonly<Workspace>,
  absolutePath: string,
  stats: BigIntStats,
  nestedRepoChecker: NestedRepoChecker,
): Promise<"directory" | "protected" | "nested-repo"> {
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({ workspace, absolutePath, identity })
  ) {
    return "protected";
  }
  const isNested = await nestedRepoChecker.isNestedRepo(absolutePath);
  return isNested ? "nested-repo" : "directory";
}

/** Inspects one parent directory prefix and determines its safety state. */
async function _inspectGitParentPrefix(
  options: Readonly<InspectGitParentOptions>,
): Promise<CachedDirectoryState> {
  const cached = options.directoryStateCache.get(options.prefix);
  if (cached !== undefined) {
    return cached;
  }
  const absolutePath = join(
    options.workspace.cwd,
    ...options.prefix.split("/"),
  );
  let stats: BigIntStats;
  try {
    stats = await lstat(absolutePath, { bigint: true });
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    throw new Error("Failed to inspect workspace parent directory.", {
      cause: error,
    });
  }
  if (stats.isSymbolicLink()) {
    throw new Error("Refused symlink parent traversal during enumeration.");
  }
  if (!stats.isDirectory()) {
    if (stats.isFile()) {
      return "regular-file";
    }
    throw new Error("Workspace parent path is not a regular directory.");
  }
  return _classifyRealParentDirectory(
    options.workspace,
    absolutePath,
    stats,
    options.nestedRepoChecker,
  );
}

/** Walks every parent directory of `segments`, rejecting unsafe symlinks. */
async function _walkGitParents(
  options: Readonly<WalkGitParentsOptions>,
): Promise<ParentWalkOutcome> {
  let prefix = "";
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    prefix = prefix === "" ? segment : `${prefix}/${segment}`;
    const prefixState = await options.getCachedDirectoryState(prefix);
    if (prefixState === "protected" || prefixState === "nested-repo") {
      return { status: "omitted", kind: prefixState, key: prefix };
    }
    if (prefixState === "missing" || prefixState === "regular-file") {
      if (options.isTracked) {
        return { status: "tracked-absent" };
      }
      throw new Error("Untracked file parent disappeared during enumeration.");
    }
  }
  return { status: "ready" };
}

/** Resolves the omission kind for an excluded Git leaf, or `undefined`. */
async function _resolveGitLeafOmission(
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
    if (getErrnoCode(error) === "ENOENT") {
      if (options.isTracked) {
        return { status: "absent" };
      }
      throw new Error("Untracked workspace file disappeared during listing.");
    }
    throw new Error("Failed to inspect workspace file during enumeration.", {
      cause: error,
    });
  }
  const omission = await _resolveGitLeafOmission({
    workspace: options.workspace,
    relativePath: options.relativePath,
    absolutePath,
    stats,
    nestedRepoChecker: options.nestedRepoChecker,
  });
  if (omission !== undefined) {
    return { status: "omitted", ...omission };
  }
  return { status: "present" };
}

/** Resolves a Git leaf entry after parent and collision checks succeed. */
async function _finalizeGitLeafEntry(
  context: Readonly<GitEntryContext>,
  relativePath: string,
  segments: readonly string[],
  isTracked: boolean,
): Promise<void> {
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
  context: Readonly<GitEntryContext>,
  rawEntry: string,
): Promise<void> {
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
  const parentOutcome = await _walkGitParents({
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
  await _finalizeGitLeafEntry(context, relativePath, segments, isTracked);
}

/** Runs the two bounded read-only Git listings needed for enumeration. */
async function _listGitWorkspacePaths(workspace: Readonly<Workspace>): Promise<{
  allRawEntries: string[];
  allRawStderr: string;
  cachedPaths: Set<string>;
  gitlinkPaths: Set<string>;
}> {
  const [allRawResult, cachedStageResult] = await Promise.all([
    runBoundedGitNulCommand({
      cwd: workspace.cwd,
      gitArguments: [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        ".",
      ],
    }),
    runBoundedGitNulCommand({
      cwd: workspace.cwd,
      gitArguments: ["ls-files", "-z", "--cached", "--stage", "--", "."],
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

/** Creates a bounded included-path collector enforcing the 10,000-file cap. */
function _createBoundedIncludedPaths(): {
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

/** Creates a cached parent-directory safety state reader for Git walks. */
function _createCachedDirectoryStateReader(
  workspace: Readonly<Workspace>,
  nestedRepoChecker: NestedRepoChecker,
): (prefix: string) => Promise<CachedDirectoryState> {
  const directoryStateCache = new Map<string, CachedDirectoryState>();
  return async (prefix) => {
    const state = await _inspectGitParentPrefix({
      workspace,
      prefix,
      nestedRepoChecker,
      directoryStateCache,
    });
    directoryStateCache.set(prefix, state);
    return state;
  };
}

/** Builds a bounded Git entry collector with cached parent lookups. */
function _createGitCollector(
  workspace: Readonly<Workspace>,
  cachedPaths: ReadonlySet<string>,
  gitlinkPaths: ReadonlySet<string>,
): {
  context: GitEntryContext;
  getResult: () => WorkspaceEnumerationDetail;
} {
  const includedPaths = _createBoundedIncludedPaths();
  const absentPaths = new Set<string>();
  const omissionTracker = createOmissionTracker();
  const nestedRepoChecker = createNestedRepoChecker();
  return {
    context: {
      workspace,
      cachedPaths,
      gitlinkPaths,
      omissionTracker,
      collisionTracker: createPathCollisionTracker(workspace.isCaseInsensitive),
      nestedRepoChecker,
      getCachedDirectoryState: _createCachedDirectoryStateReader(
        workspace,
        nestedRepoChecker,
      ),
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
        cachedPaths: new Set(cachedPaths),
        absentPaths,
        omissions: omissionTracker.toRecord(),
      };
    },
  };
}

/** Enumerates tracked and nonignored untracked paths in a Git repository. */
async function _enumerateGitWorkspace(
  workspace: Readonly<Workspace>,
): Promise<WorkspaceEnumerationDetail> {
  const { allRawEntries, allRawStderr, cachedPaths, gitlinkPaths } =
    await _listGitWorkspacePaths(workspace);
  const collector = _createGitCollector(workspace, cachedPaths, gitlinkPaths);
  await validateGitListingStderr({
    workspace,
    stderrText: allRawStderr,
    omissionTracker: collector.context.omissionTracker,
  });
  for (const rawEntry of allRawEntries) {
    await _evaluateGitListedEntry(collector.context, rawEntry);
  }
  return collector.getResult();
}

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
  entryName: string,
  isCaseInsensitive: boolean,
): "protected" | "node_modules" | undefined {
  if (isProtectedComponent(entryName, isCaseInsensitive)) {
    return "protected";
  }
  const normalized = isCaseInsensitive ? entryName.toLowerCase() : entryName;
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
  if (stats.nlink > 1n) {
    return { status: "omitted", kind: "hardlink" };
  }
  return { status: "included", relativePath };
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
  const nameExclusion = _findPlainEntryNameExclusion(
    options.entryName,
    options.workspace.isCaseInsensitive,
  );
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

/** Calls Node's `opendir` while permitting documented `"buffer"` encoding. */
function _openPlainDirectory(
  directoryPath: string,
  options?: Readonly<PlainOpenDirOptions>,
): Promise<PlainDirectoryHandle> {
  return opendir(
    directoryPath,
    options as OpenDirOptions | undefined,
  ) as Promise<PlainDirectoryHandle>;
}

/** Decodes a raw buffer-mode directory entry name strictly as UTF-8. */
function _decodeDirectoryEntryName(rawName: Buffer | string): string {
  if (!(rawName instanceof Uint8Array)) {
    throw new Error(
      "Plain directory entry must be decoded from raw UTF-8 bytes.",
    );
  }
  return decodeStrictUtf8Bytes(rawName);
}

/** Reads sorted direct entry names of one directory within remaining budget. */
async function _readSortedDirectoryEntries(
  options: Readonly<{
    absoluteDirectory: string;
    remainingEntryBudget: number;
    opendirFunction: PlainWalkIo["opendir"];
  }>,
): Promise<string[]> {
  const directoryHandle = await options.opendirFunction(
    options.absoluteDirectory,
    { encoding: "buffer" },
  );
  const entryNames: string[] = [];
  try {
    while (true) {
      const entry = await directoryHandle.read();
      if (entry === null) {
        break;
      }
      if (entryNames.length >= options.remainingEntryBudget) {
        throw new Error("Plain directory walk exceeded entry scan bound.");
      }
      entryNames.push(_decodeDirectoryEntryName(entry.name));
    }
  } finally {
    await directoryHandle.close();
  }
  entryNames.sort();
  return entryNames;
}

/** Verifies a queued plain directory and parents stay real and unchanged. */
async function _assertQueuedPlainDirectoryIntact(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    queueEntry: Readonly<PlainDirectoryQueueItem>;
    absoluteDirectory: string;
    lstatFunction: typeof lstat;
  }>,
): Promise<void> {
  const { workspace, queueEntry, absoluteDirectory, lstatFunction } = options;
  if (queueEntry.relativeDirectory !== "") {
    const segments = validateRelativePathSegments(queueEntry.relativeDirectory);
    await assertSafeParentChain({ workspace, segments, lstatFunction });
  }
  const liveStats = await lstatFunction(absoluteDirectory, { bigint: true });
  if (liveStats.isSymbolicLink() || !liveStats.isDirectory()) {
    throw new Error(
      "Queued workspace directory changed to a symlink or non-directory.",
    );
  }
  const liveIdentity: FileIdentity = {
    dev: liveStats.dev,
    ino: liveStats.ino,
  };
  if (!areIdentitiesEqual(liveIdentity, queueEntry.identity)) {
    throw new Error("Queued workspace directory identity changed during walk.");
  }
}

/** Processes sorted entry names for one plain-folder directory. */
async function _applyPlainDirectoryEntries(
  context: Readonly<PlainWalkContext>,
  queueEntry: Readonly<PlainDirectoryQueueItem>,
  entryNames: readonly string[],
): Promise<void> {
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
  workspace: Readonly<Workspace>,
  lstatFunction: typeof lstat,
): {
  context: PlainWalkContext;
  directoryQueue: PlainDirectoryQueueItem[];
  getResult: () => WorkspaceEnumerationDetail;
} {
  const includedPaths = _createBoundedIncludedPaths();
  const omissionTracker = createOmissionTracker();
  const collisionTracker = createPathCollisionTracker(
    workspace.isCaseInsensitive,
  );
  const nestedRepoChecker = createNestedRepoChecker();
  const directoryQueue: PlainDirectoryQueueItem[] = [
    { relativeDirectory: "", depth: 0, identity: workspace.cwdIdentity },
  ];
  const context: PlainWalkContext = {
    workspace,
    omissionTracker,
    collisionTracker,
    nestedRepoChecker,
    lstatFunction,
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

/** Walks a confirmed non-repository directory using bounded `opendir`. */
async function _enumeratePlainWorkspace(
  workspace: Readonly<Workspace>,
  plainWalkIo: Readonly<PlainWalkIo>,
): Promise<WorkspaceEnumerationDetail> {
  const collector = _createPlainWalkCollector(workspace, plainWalkIo.lstat);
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
    await _assertQueuedPlainDirectoryIntact({
      workspace,
      queueEntry,
      absoluteDirectory,
      lstatFunction: plainWalkIo.lstat,
    });
    const entryNames = await _readSortedDirectoryEntries({
      absoluteDirectory,
      remainingEntryBudget: _MAX_PLAIN_WALK_ENTRIES - visitedEntryCount,
      opendirFunction: plainWalkIo.opendir,
    });
    await _assertQueuedPlainDirectoryIntact({
      workspace,
      queueEntry,
      absoluteDirectory,
      lstatFunction: plainWalkIo.lstat,
    });
    visitedEntryCount += entryNames.length;
    await _applyPlainDirectoryEntries(
      collector.context,
      queueEntry,
      entryNames,
    );
  }
  return collector.getResult();
}

/**
 * Enumerates workspace files alongside Git cached and tracked-absent sets.
 * Never falls back to plain-folder walking on any Git error.
 */
export async function enumerateDetailed(
  workspace: Readonly<Workspace>,
  options: Readonly<{ plainWalkIo?: Partial<PlainWalkIo> }> = {},
): Promise<WorkspaceEnumerationDetail> {
  await assertWorkspaceCwdIntact(workspace);
  if (workspace.git.status === "error") {
    throw new Error(
      "Cannot enumerate workspace because Git inspection failed.",
    );
  }
  if (workspace.git.status === "repo") {
    return _enumerateGitWorkspace(workspace);
  }
  const freshGit = await discoverGitRoots(workspace.cwd);
  if (freshGit.status !== "none") {
    throw new Error(
      "Cannot use plain-directory enumeration when Git state is not confirmed none.",
    );
  }
  return _enumeratePlainWorkspace(workspace, {
    lstat: options.plainWalkIo?.lstat ?? lstat,
    opendir: options.plainWalkIo?.opendir ?? _openPlainDirectory,
  });
}

/**
 * Enumerates recoverable workspace file paths under `workspace.cwd` together
 * with omission counts by exclusion category.
 */
export async function enumerate(
  workspace: Readonly<Workspace>,
): Promise<EnumerationResult> {
  const detailed = await enumerateDetailed(workspace);
  return {
    paths: detailed.paths,
    omissions: detailed.omissions,
  };
}
