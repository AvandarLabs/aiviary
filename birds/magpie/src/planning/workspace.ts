import type { BigIntStats } from "node:fs";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, parse, sep } from "node:path";
import { resolveBirdHome } from "@avandar/aiviary-core";
import { MAGPIE_BRAND } from "../brand.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  createPathCollisionTracker,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { rescanWorkspace } from "../guards/checkpoint/rescanHelpers.ts";
import { assertPrivateRealDirectory } from "../guards/checkpoint/storageHelpers/privateDirectoryHelpers.ts";
import { assertValidStorageId } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { createRetainedPathTracker } from "../guards/checkpoint/treeIdentity/createRetainedPathTracker.ts";
import {
  assertCapturedScopeIntact,
  assertDeclarationDigest,
  buildSortedTreeRowsFromSnapshot,
  hashTreeRows,
  type TreeRow,
} from "../guards/checkpoint/treeIdentity/createTreeIdentity.ts";
import {
  detectCaseInsensitive,
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
  makePrefixesFromNormalizedPath,
  normalizeDarwinAliasPrefix,
} from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { inspectDirectoryGitAdminStatus } from "../guards/safety/pathsGitHelpers/pathsGitHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../guards/safety/safety.types.ts";
import {
  createWorkspaceCwdScope,
  type WorkspaceCwdScope,
} from "../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { isSafePlanningRelativePath } from "./records.ts";

/** Maximum UTF-8 byte length for a bounded eligible path listing (16 KiB). */
export const MAX_PLAN_PATH_LISTING_BYTES = 16_384;

const _PRIVATE_DIR_MODE = 0o700;

/** Decimal string encoding of a POSIX `(dev, ino)` filesystem identity. */
export type DecimalFileIdentity = {
  dev: string;
  ino: string;
};

/** Validated Git root paths and admin directory identities bound to a scan. */
export type PlanTreeGitBinding = {
  topLevel: string;
  gitDir: string;
  gitCommonDir: string;
  identities: DecimalFileIdentity[];
};

/** Sorted whole eligible path listing bounded to 16 KiB UTF-8 with omissions. */
export type EligiblePathListing = {
  paths: string[];
  omittedCount: number;
  excludedCount: number;
  totalCount: number;
  byteLength: number;
};

/**
 * Immutable workspace tree binding produced by `scanPlanTree` for pinning,
 * persistence, revalidation, and bounded prompt path listing.
 */
export type TreeBinding = {
  runId: string;
  cwd: string;
  cwdIdentity: DecimalFileIdentity;
  sourceMode: "git" | "plain";
  declarationDigest: string;
  git: PlanTreeGitBinding | undefined;
  digest: string;
  initialPaths: string[];
  presentPaths: string[];
  omissions: Record<string, number>;
  pathListing: EligiblePathListing;
};

/** Options for constructing a validated read-only planning `WorkspaceScope`. */
export type CreatePlanningScopeOptions = {
  cwd: string;
  home?: string;
  create: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  userHome?: string;
  gitEnv?: Readonly<Record<string, string>>;
};

/** Options for one read-only planning workspace tree scan. */
export type ScanPlanTreeOptions = {
  scope: WorkspaceScope;
  runId: string;
  declarationDigest: string;
  retainedPaths?: ReadonlySet<string> | readonly string[];
  gitEnv?: Record<string, string>;
};

/** Options for validating planned file targets against a live scope. */
export type AssertPlanTargetsOptions = {
  scope: WorkspaceScope;
  files: readonly string[];
  gitEnv?: Record<string, string>;
};

type ExistingPrefixScan = {
  deepestExistingPath: string;
  deepestExistingStats: BigIntStats;
  lastExistingIndex: number;
  missingSegments: string[];
};

type InspectedHomePrefix = {
  canonicalExistingPrefix: string;
  missingSegments: string[];
  candidateCanonicalHome: string;
  existingHomeIdentity: FileIdentity | undefined;
  existingPrefixIdentities: FileIdentity[];
};

/** Deterministic UTF-16 code-unit comparator independent of host locale. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Encodes a `FileIdentity` into JSON-safe decimal string fields. */
function _toDecimalFileIdentity(
  identity: Readonly<FileIdentity>,
): DecimalFileIdentity {
  return {
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
  };
}

/**
 * Builds a deterministic UTF-16 code-unit sorted listing of lexically readable
 * whole eligible names fitting within `maxBytes` UTF-8 bytes (default 16 KiB).
 *
 * Filters names through `isSafePlanningRelativePath` before budgeting so
 * unreadable names never consume listing space and are counted separately in
 * `excludedCount` while `omittedCount` counts readable names past the byte cap.
 */
export function buildEligiblePathListing(
  paths: readonly string[],
  maxBytes = MAX_PLAN_PATH_LISTING_BYTES,
): EligiblePathListing {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error("Path listing byte limit must be a non-negative integer.");
  }
  const uniquePaths = Array.from(new Set(paths));
  const readableSorted = uniquePaths
    .filter(isSafePlanningRelativePath)
    .sort(_compareCodeUnits);
  const excludedCount = uniquePaths.length - readableSorted.length;
  const included: string[] = [];
  let byteLength = 0;
  let stopped = false;
  readableSorted.forEach((relativePath) => {
    if (stopped) {
      return;
    }
    const separatorBytes = included.length === 0 ? 0 : 1;
    const entryBytes = Buffer.byteLength(relativePath, "utf8");
    if (byteLength + separatorBytes + entryBytes > maxBytes) {
      stopped = true;
      return;
    }
    included.push(relativePath);
    byteLength += separatorBytes + entryBytes;
  });
  return {
    paths: included,
    omittedCount: readableSorted.length - included.length,
    excludedCount,
    totalCount: readableSorted.length,
    byteLength,
  };
}

/** Validates an absolute, non-root bird-home candidate with no `..` or NUL. */
function _assertCleanAbsoluteHome(inputPath: string): string {
  if (inputPath === "" || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new Error("Bird home must be a clean absolute path.");
  }
  if (inputPath.split(/[/\\]/).includes("..")) {
    throw new Error("Bird home must not contain parent traversal segments.");
  }
  const normalized = normalize(inputPath);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error("Bird home must not be the filesystem root.");
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Resolves the target bird home path through core `resolveBirdHome`. */
function _resolveRequestedBirdHome(
  options: Readonly<CreatePlanningScopeOptions>,
): string {
  if (options.home !== undefined) {
    const cleanExplicit = _assertCleanAbsoluteHome(options.home);
    const resolved = resolveBirdHome({
      name: MAGPIE_BRAND.name,
      env: { MAGPIE_HOME: cleanExplicit },
    });
    return _assertCleanAbsoluteHome(resolved);
  }
  const env = options.env ?? process.env;
  const rawOverride = env["MAGPIE_HOME"];
  if (
    rawOverride !== undefined &&
    (rawOverride.includes("\0") || rawOverride.split(/[/\\]/).includes(".."))
  ) {
    throw new Error("MAGPIE_HOME must not contain NUL or parent traversal.");
  }
  const resolved = resolveBirdHome({
    name: MAGPIE_BRAND.name,
    env,
    userHome: options.userHome,
  });
  return _assertCleanAbsoluteHome(resolved);
}

/** Rejects world-writable directories lacking the sticky bit. */
function _assertNotWorldWritableDir(
  options: Readonly<{ stats: BigIntStats; label: string }>,
): void {
  const modeBits = Number(options.stats.mode & 0o7777n);
  if ((modeBits & 0o002) !== 0 && (modeBits & 0o1000) === 0) {
    throw new Error(
      `Unsafe ${options.label}: world-writable directory without sticky bit.`,
    );
  }
}

/** Probes one home path prefix without following links or creating dirs. */
async function _probeHomePrefixSegment(
  prefix: string,
): Promise<{ status: "missing" } | { status: "present"; stats: BigIntStats }> {
  let stats: BigIntStats;
  try {
    stats = await lstat(prefix, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return { status: "missing" };
    }
    throw new Error("Failed to inspect birdHome ancestor directory.", {
      cause: error,
    });
  }
  if (!stats.isSymbolicLink()) {
    if (!stats.isDirectory()) {
      throw new Error(`birdHome contains a non-directory segment: ${prefix}`);
    }
    _assertNotWorldWritableDir({ stats, label: "birdHome ancestor" });
  }
  return { status: "present", stats };
}

/** Walks existing prefixes of `normalizedHome` without creating directories. */
async function _findExistingHomePrefix(
  normalizedHome: string,
): Promise<ExistingPrefixScan> {
  const prefixes = makePrefixesFromNormalizedPath(normalizedHome);
  const rootPath = prefixes[0] ?? parse(normalizedHome).root;
  let deepestExistingPath = rootPath;
  let deepestExistingStats = await lstat(rootPath, { bigint: true });
  let lastExistingIndex = 0;

  for (let index = 1; index < prefixes.length; index += 1) {
    const prefix = prefixes[index];
    if (prefix === undefined) {
      break;
    }
    const probe = await _probeHomePrefixSegment(prefix);
    if (probe.status === "missing") {
      return {
        deepestExistingPath,
        deepestExistingStats,
        lastExistingIndex,
        missingSegments: prefixes.slice(index).map((item) => {
          return basename(item);
        }),
      };
    }
    deepestExistingPath = prefix;
    deepestExistingStats = probe.stats;
    lastExistingIndex = index;
  }
  return {
    deepestExistingPath,
    deepestExistingStats,
    lastExistingIndex,
    missingSegments: [],
  };
}

/** Collects `(dev, ino)` identities for every existing prefix of `dirPath`. */
async function _collectPrefixIdentities(
  dirPath: string,
): Promise<FileIdentity[]> {
  const prefixes = makePrefixesFromNormalizedPath(dirPath);
  const statsList = await Promise.all(
    prefixes.map((prefix) => {
      return lstat(prefix, { bigint: true });
    }),
  );
  return statsList.map((entry) => {
    return { dev: entry.dev, ino: entry.ino };
  });
}

/** Resolves expected dir identity, dereferencing verified Darwin links only. */
async function _resolveExpectedPrefixIdentity(
  options: Readonly<{
    found: ExistingPrefixScan;
    canonicalExistingPrefix: string;
  }>,
): Promise<FileIdentity> {
  const { found, canonicalExistingPrefix } = options;
  const recordedIdentity: FileIdentity = {
    dev: found.deepestExistingStats.dev,
    ino: found.deepestExistingStats.ino,
  };
  if (
    !found.deepestExistingStats.isSymbolicLink() ||
    canonicalExistingPrefix === found.deepestExistingPath
  ) {
    return recordedIdentity;
  }
  const linkStats = await lstat(found.deepestExistingPath, { bigint: true });
  if (
    !linkStats.isSymbolicLink() ||
    !areIdentitiesEqual({
      left: { dev: linkStats.dev, ino: linkStats.ino },
      right: recordedIdentity,
    })
  ) {
    throw new Error("birdHome existing prefix changed during validation.");
  }
  const targetStats = await stat(found.deepestExistingPath, { bigint: true });
  return { dev: targetStats.dev, ino: targetStats.ino };
}

/** Re-verifies canonical existing prefix stats and ownership when present. */
async function _verifyCanonicalExistingPrefix(
  options: Readonly<{ found: ExistingPrefixScan }>,
): Promise<{
  canonicalExistingPrefix: string;
  existingHomeIdentity: FileIdentity | undefined;
}> {
  const { found } = options;
  const canonicalExistingPrefix =
    found.lastExistingIndex === 0
      ? found.deepestExistingPath
      : await getSafeRealDirectoryFromPath({
          path: found.deepestExistingPath,
          label: "birdHome",
        });
  const [liveStats, expectedIdentity] = await Promise.all([
    lstat(canonicalExistingPrefix, { bigint: true }),
    _resolveExpectedPrefixIdentity({ found, canonicalExistingPrefix }),
  ]);
  const liveIdentity: FileIdentity = { dev: liveStats.dev, ino: liveStats.ino };
  if (
    liveStats.isSymbolicLink() ||
    !liveStats.isDirectory() ||
    !areIdentitiesEqual({ left: liveIdentity, right: expectedIdentity })
  ) {
    throw new Error("birdHome existing prefix changed during validation.");
  }
  _assertNotWorldWritableDir({ stats: liveStats, label: "birdHome" });
  if (found.missingSegments.length > 0) {
    return { canonicalExistingPrefix, existingHomeIdentity: undefined };
  }
  if (
    typeof process.getuid === "function" &&
    liveStats.uid !== BigInt(process.getuid())
  ) {
    throw new Error("Unsafe birdHome: unexpected directory owner.");
  }
  return { canonicalExistingPrefix, existingHomeIdentity: liveIdentity };
}

/** Validates existing home prefixes, missing suffix, and Git admin boundary. */
async function _inspectRequestedHome(
  options: Readonly<{
    normalizedHome: string;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<InspectedHomePrefix> {
  const found = await _findExistingHomePrefix(options.normalizedHome);
  const verified = await _verifyCanonicalExistingPrefix({ found });
  const hasDotGitSuffix = found.missingSegments.some((segment) => {
    return segment.toLowerCase() === ".git";
  });
  if (hasDotGitSuffix) {
    throw new Error("birdHome must not reside inside a .git directory.");
  }
  const adminStatus = await inspectDirectoryGitAdminStatus(
    verified.canonicalExistingPrefix,
    options.gitEnv,
  );
  if (adminStatus.status !== "outside") {
    throw new Error("birdHome must not reside in a Git admin directory.");
  }
  const existingPrefixIdentities = await _collectPrefixIdentities(
    verified.canonicalExistingPrefix,
  );
  return {
    canonicalExistingPrefix: verified.canonicalExistingPrefix,
    missingSegments: found.missingSegments,
    candidateCanonicalHome: join(
      verified.canonicalExistingPrefix,
      ...found.missingSegments,
    ),
    existingHomeIdentity: verified.existingHomeIdentity,
    existingPrefixIdentities,
  };
}

/** Validates that resolved cwd Git state is usable for read-only planning. */
function _assertPlanningCwdGitValid(
  cwdScope: Readonly<WorkspaceCwdScope>,
): void {
  if (cwdScope.git.status === "error") {
    throw new Error(cwdScope.git.reason);
  }
  if (cwdScope.git.status !== "repo") {
    return;
  }
  const { gitDir, gitCommonDir, topLevel } = cwdScope.git;
  const isCaseInsensitive = cwdScope.isCaseInsensitive;
  if (
    isPathWithin({ parent: gitDir, child: cwdScope.cwd, isCaseInsensitive }) ||
    isPathWithin({
      parent: gitCommonDir,
      child: cwdScope.cwd,
      isCaseInsensitive,
    })
  ) {
    throw new Error(
      "Planning workspace cwd must not reside inside a Git admin directory.",
    );
  }
  if (
    !isPathWithin({ parent: topLevel, child: cwdScope.cwd, isCaseInsensitive })
  ) {
    throw new Error("Planning workspace cwd lies outside its Git top-level.");
  }
}

/** Collects boundary roots and target identities that home may not overlap. */
async function _collectProtectedBoundaryRoots(
  cwdScope: Readonly<WorkspaceCwdScope>,
): Promise<{
  roots: string[];
  targetIdentities: FileIdentity[];
  ancestorIdentities: FileIdentity[];
}> {
  const darwinLexicalCwd = await normalizeDarwinAliasPrefix(
    cwdScope.lexicalCwd,
  );
  const canonicalRoots = [
    cwdScope.cwd,
    ...(cwdScope.git.status === "repo"
      ? [cwdScope.git.topLevel, cwdScope.git.gitDir, cwdScope.git.gitCommonDir]
      : []),
  ];
  const roots = Array.from(
    new Set([...canonicalRoots, cwdScope.lexicalCwd, darwinLexicalCwd]),
  );
  const targetIdentities: FileIdentity[] = [
    cwdScope.cwdIdentity,
    ...cwdScope.gitIdentities,
  ];
  if (cwdScope.git.status === "repo") {
    const topStats = await lstat(cwdScope.git.topLevel, { bigint: true });
    targetIdentities.push({ dev: topStats.dev, ino: topStats.ino });
  }
  const ancestorGroups = await Promise.all(
    canonicalRoots.map((rootPath) => {
      return _collectPrefixIdentities(rootPath);
    }),
  );
  return {
    roots,
    targetIdentities,
    ancestorIdentities: ancestorGroups.flat(),
  };
}

/** Checks inode-level nested or inverse overlap against protected roots. */
function _hasBoundaryIdentityOverlap(
  options: Readonly<{
    existingHomeIdentity: FileIdentity | undefined;
    existingPrefixIdentities: readonly FileIdentity[];
    targetIdentities: readonly FileIdentity[];
    ancestorIdentities: readonly FileIdentity[];
  }>,
): boolean {
  const hasNested = options.existingPrefixIdentities.some((prefixIdentity) => {
    return options.targetIdentities.some((targetIdentity) => {
      return areIdentitiesEqual({
        left: prefixIdentity,
        right: targetIdentity,
      });
    });
  });
  const hasInverse =
    options.existingHomeIdentity !== undefined &&
    options.ancestorIdentities.some((ancestorIdentity) => {
      return areIdentitiesEqual({
        left: options.existingHomeIdentity,
        right: ancestorIdentity,
      });
    });
  return hasNested || hasInverse;
}

/** Rejects bidirectional path and identity overlaps between home and roots. */
async function _assertNoRootOverlap(
  options: Readonly<{
    cwdScope: WorkspaceCwdScope;
    candidateCanonicalHome: string;
    canonicalExistingPrefix: string;
    existingHomeIdentity: FileIdentity | undefined;
    existingPrefixIdentities: readonly FileIdentity[];
  }>,
): Promise<void> {
  const homeCaseInsensitive = await detectCaseInsensitive(
    options.canonicalExistingPrefix,
  );
  const isCaseInsensitive =
    options.cwdScope.isCaseInsensitive || homeCaseInsensitive;
  const boundaries = await _collectProtectedBoundaryRoots(options.cwdScope);
  const hasPathOverlap = boundaries.roots.some((boundaryRoot) => {
    return (
      isPathWithin({
        parent: boundaryRoot,
        child: options.candidateCanonicalHome,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: options.candidateCanonicalHome,
        child: boundaryRoot,
        isCaseInsensitive,
      })
    );
  });
  if (hasPathOverlap) {
    throw new Error(
      "Bird home must not overlap workspace cwd, repository, or Git admin roots.",
    );
  }
  if (
    _hasBoundaryIdentityOverlap({
      existingHomeIdentity: options.existingHomeIdentity,
      existingPrefixIdentities: options.existingPrefixIdentities,
      targetIdentities: boundaries.targetIdentities,
      ancestorIdentities: boundaries.ancestorIdentities,
    })
  ) {
    throw new Error(
      "Bird home identity overlaps workspace cwd, repository, or Git admin roots.",
    );
  }
}

/** Creates missing suffix directories privately (`0700`) and verifies them. */
async function _createPrivateMissingSuffix(
  options: Readonly<{
    canonicalExistingPrefix: string;
    missingSegments: readonly string[];
    candidateCanonicalHome: string;
  }>,
): Promise<{ birdHome: string; birdHomeIdentity: FileIdentity }> {
  let currentPath = options.canonicalExistingPrefix;
  let lastIdentity: FileIdentity | undefined;
  for (const segment of options.missingSegments) {
    currentPath = join(currentPath, segment);
    try {
      await mkdir(currentPath, { mode: _PRIVATE_DIR_MODE });
    } catch (error: unknown) {
      if (getErrnoCodeFromError(error) !== "EEXIST") {
        throw new Error("Failed to create private birdHome directory.", {
          cause: error,
        });
      }
    }
    lastIdentity = await assertPrivateRealDirectory({
      directoryPath: currentPath,
      label: "birdHome",
    });
  }
  const verifiedHome = await getSafeRealDirectoryFromPath({
    path: options.candidateCanonicalHome,
    label: "birdHome",
  });
  if (verifiedHome !== options.candidateCanonicalHome) {
    throw new Error("Created birdHome canonical path drifted.");
  }
  const verifiedIdentity = await assertPrivateRealDirectory({
    directoryPath: verifiedHome,
    label: "birdHome",
    expectedIdentity: lastIdentity,
  });
  return { birdHome: verifiedHome, birdHomeIdentity: verifiedIdentity };
}

/** Creates missing home dirs and rechecks overlap and live scope intactness. */
async function _createAndVerifyScopeHome(
  options: Readonly<{
    cwdScope: WorkspaceCwdScope;
    inspectedHome: InspectedHomePrefix;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<WorkspaceScope> {
  const { cwdScope, inspectedHome, gitEnv } = options;
  const created = await _createPrivateMissingSuffix({
    canonicalExistingPrefix: inspectedHome.canonicalExistingPrefix,
    missingSegments: inspectedHome.missingSegments,
    candidateCanonicalHome: inspectedHome.candidateCanonicalHome,
  });
  const createdPrefixIdentities = await _collectPrefixIdentities(
    created.birdHome,
  );
  await _assertNoRootOverlap({
    cwdScope,
    candidateCanonicalHome: created.birdHome,
    canonicalExistingPrefix: created.birdHome,
    existingHomeIdentity: created.birdHomeIdentity,
    existingPrefixIdentities: createdPrefixIdentities,
  });
  const scope: WorkspaceScope = {
    ...cwdScope,
    birdHome: created.birdHome,
    birdHomeIdentity: created.birdHomeIdentity,
  };
  await assertCapturedScopeIntact({
    workspace: scope,
    sourceMode: scope.git.status === "repo" ? "git" : "plain",
    gitEnv,
  });
  return scope;
}

/**
 * Resolves and validates a read-only planning `WorkspaceScope` using core
 * `resolveBirdHome`, checking cwd, Git roots, unsafe ancestors, and root
 * overlaps before creating any directory.
 *
 * Creates missing private `0700` home directories only when `create` is `true`
 * and never creates directories on lookup (`create: false`).
 */
export async function createPlanningScope(
  options: Readonly<CreatePlanningScopeOptions>,
): Promise<WorkspaceScope> {
  const cwdScope = await createWorkspaceCwdScope({
    cwd: options.cwd,
    gitEnv: options.gitEnv,
  });
  _assertPlanningCwdGitValid(cwdScope);
  const normalizedHome = _resolveRequestedBirdHome(options);
  const inspectedHome = await _inspectRequestedHome({
    normalizedHome,
    gitEnv: options.gitEnv,
  });
  await _assertNoRootOverlap({
    cwdScope,
    candidateCanonicalHome: inspectedHome.candidateCanonicalHome,
    canonicalExistingPrefix: inspectedHome.canonicalExistingPrefix,
    existingHomeIdentity: inspectedHome.existingHomeIdentity,
    existingPrefixIdentities: inspectedHome.existingPrefixIdentities,
  });
  if (inspectedHome.missingSegments.length === 0 || !options.create) {
    return {
      ...cwdScope,
      birdHome: inspectedHome.candidateCanonicalHome,
      birdHomeIdentity: inspectedHome.existingHomeIdentity,
    };
  }
  return _createAndVerifyScopeHome({
    cwdScope,
    inspectedHome,
    gitEnv: options.gitEnv,
  });
}

/** Verifies an existing `birdHomeIdentity` on `scope` has not drifted. */
async function _assertBirdHomeIntactIfPresent(
  scope: Readonly<WorkspaceScope>,
): Promise<void> {
  if (scope.birdHomeIdentity === undefined) {
    return;
  }
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: scope.birdHome,
    label: "birdHome",
  });
  if (canonicalHome !== scope.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const stats = await lstat(canonicalHome, { bigint: true });
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: scope.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
}

/** Validates and deduplicates retained paths within checkpoint limits. */
function _createValidatedRetainedTracker(
  options: Readonly<{
    isCaseInsensitive: boolean;
    retainedPaths: ReadonlySet<string> | readonly string[] | undefined;
  }>,
): ReturnType<typeof createRetainedPathTracker> {
  const initialSet = new Set<string>();
  const collisionTracker = createPathCollisionTracker(
    options.isCaseInsensitive,
  );
  const rawList =
    options.retainedPaths === undefined
      ? []
      : Array.from(options.retainedPaths);
  rawList.forEach((relativePath) => {
    validateRelativePathSegments(relativePath);
    if (!collisionTracker.isDuplicateOrRecord(relativePath)) {
      initialSet.add(relativePath);
    }
  });
  const tracker = createRetainedPathTracker({
    isCaseInsensitive: options.isCaseInsensitive,
    initialPaths: initialSet,
  });
  if (tracker.hasOverflowed()) {
    throw new Error("Planning workspace scan exceeded retained path limit.");
  }
  return tracker;
}

/** Builds optional serialized Git root and identity metadata for a binding. */
function _buildPlanTreeGitBinding(
  scope: Readonly<WorkspaceScope>,
): PlanTreeGitBinding | undefined {
  if (scope.git.status !== "repo") {
    return undefined;
  }
  return {
    topLevel: scope.git.topLevel,
    gitDir: scope.git.gitDir,
    gitCommonDir: scope.git.gitCommonDir,
    identities: scope.gitIdentities.map(_toDecimalFileIdentity),
  };
}

/** Builds the serialized `TreeBinding` from validated rows and omissions. */
function _buildTreeBindingFromRows(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    sourceMode: "git" | "plain";
    declarationDigest: string;
    rows: readonly TreeRow[];
    omissions: Readonly<Record<string, number>>;
  }>,
): TreeBinding {
  const { scope, runId, sourceMode, declarationDigest, rows, omissions } =
    options;
  const digest = hashTreeRows({
    runId,
    workspace: scope,
    sourceMode,
    declarationDigest,
    rows,
  });
  const initialPaths = rows.map((row) => {
    return row[0];
  });
  const presentPaths = rows
    .filter((row) => {
      return row[1] === "present";
    })
    .map((row) => {
      return row[0];
    });
  return {
    runId,
    cwd: scope.cwd,
    cwdIdentity: _toDecimalFileIdentity(scope.cwdIdentity),
    sourceMode,
    declarationDigest,
    git: _buildPlanTreeGitBinding(scope),
    digest,
    initialPaths,
    presentPaths,
    omissions: { ...omissions },
    pathListing: buildEligiblePathListing(presentPaths),
  };
}

/**
 * Performs a read-only workspace scan pinned to `scope`, `runId`, and
 * `declarationDigest`, sharing M5's sorted row encoding and SHA-256 digest
 * without creating checkpoints, ledgers, or progress observations.
 */
export async function scanPlanTree(
  options: Readonly<ScanPlanTreeOptions>,
): Promise<TreeBinding> {
  const { scope, declarationDigest, gitEnv } = options;
  const runId = assertValidStorageId({
    identifier: options.runId,
    label: "run",
  });
  assertDeclarationDigest(declarationDigest);
  if (scope.git.status === "error") {
    throw new Error(scope.git.reason);
  }
  const sourceMode = scope.git.status === "repo" ? "git" : "plain";
  const retainedTracker = _createValidatedRetainedTracker({
    isCaseInsensitive: scope.isCaseInsensitive,
    retainedPaths: options.retainedPaths,
  });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
  const snapshot = await rescanWorkspace({
    workspace: scope,
    retainedPaths: retainedTracker.snapshotPaths(),
    gitEnv,
  });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
  const rows = buildSortedTreeRowsFromSnapshot(snapshot);
  retainedTracker.recordSnapshot(snapshot);
  if (retainedTracker.hasOverflowed()) {
    throw new Error("Planning workspace scan exceeded retained path limit.");
  }
  return _buildTreeBindingFromRows({
    scope,
    runId,
    sourceMode,
    declarationDigest,
    rows,
    omissions: snapshot.omissions,
  });
}

/** Verifies one existing parent directory of a plan target is real and safe. */
async function _inspectOnePlanTargetParent(
  options: Readonly<{
    scope: WorkspaceScope;
    parentPath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"ready" | "missing"> {
  const { scope, parentPath, nestedRepoChecker } = options;
  let stats: BigIntStats;
  try {
    stats = await lstat(parentPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return "missing";
    }
    throw new Error("Plan target parent is inaccessible or invalid.", {
      cause: error,
    });
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Plan target parent must be a real directory.");
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: parentPath,
      identity,
    })
  ) {
    throw new Error("Plan target parent resides in a protected location.");
  }
  if (await nestedRepoChecker.isNestedRepo(parentPath)) {
    throw new Error("Plan target parent resides in a nested repository.");
  }
  if ((await realpath(parentPath)) !== parentPath) {
    throw new Error("Plan target parent canonical path drifted.");
  }
  return "ready";
}

/** Walks parent segments of a plan target, checking real safe ancestors. */
async function _walkPlanTargetParents(
  options: Readonly<{
    scope: WorkspaceScope;
    segments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<"all-exist" | "missing-parent"> {
  let currentPath = options.scope.cwd;
  for (let index = 0; index < options.segments.length - 1; index += 1) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const state = await _inspectOnePlanTargetParent({
      scope: options.scope,
      parentPath: currentPath,
      nestedRepoChecker: options.nestedRepoChecker,
    });
    if (state === "missing") {
      return "missing-parent";
    }
  }
  return "all-exist";
}

/** Validates that a missing target path cannot collide with protected roots. */
function _assertMissingTargetSafe(
  options: Readonly<{ scope: WorkspaceScope; segments: readonly string[] }>,
): void {
  let currentPath = options.scope.cwd;
  options.segments.forEach((segment) => {
    currentPath = join(currentPath, segment);
    if (
      isProtectedWorkspacePathOrIdentity({
        workspace: options.scope,
        absolutePath: currentPath,
      })
    ) {
      throw new Error("Plan target resides inside a protected root.");
    }
  });
}

/** Verifies an existing leaf target is an eligible single-link regular file. */
async function _assertExistingTargetEligible(
  options: Readonly<{
    scope: WorkspaceScope;
    relativePath: string;
    leafPath: string;
    leafStats: BigIntStats;
    presentEligiblePaths: ReadonlySet<string>;
  }>,
): Promise<void> {
  const { scope, relativePath, leafPath, leafStats, presentEligiblePaths } =
    options;
  const leafIdentity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    leafStats.isSymbolicLink() ||
    !leafStats.isFile() ||
    leafStats.nlink !== 1n ||
    isProtectedWorkspacePathOrIdentity({
      workspace: scope,
      absolutePath: leafPath,
      identity: leafIdentity,
    }) ||
    (await realpath(leafPath)) !== leafPath ||
    !presentEligiblePaths.has(relativePath)
  ) {
    throw new Error(`Ineligible existing plan target: ${relativePath}`);
  }
}

/** Validates one existing or new target file path against `scope`. */
async function _assertOnePlanTarget(
  options: Readonly<{
    scope: WorkspaceScope;
    relativePath: string;
    presentEligiblePaths: ReadonlySet<string>;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const { scope, relativePath, presentEligiblePaths, nestedRepoChecker } =
    options;
  if (!isSafePlanningRelativePath(relativePath)) {
    throw new Error(`Unsafe plan target path: ${relativePath}`);
  }
  const segments = validateRelativePathSegments(relativePath);
  const parentState = await _walkPlanTargetParents({
    scope,
    segments,
    nestedRepoChecker,
  });
  if (parentState === "missing-parent") {
    _assertMissingTargetSafe({ scope, segments });
    return;
  }
  const leafPath = join(scope.cwd, ...segments);
  let leafStats: BigIntStats;
  try {
    leafStats = await lstat(leafPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      _assertMissingTargetSafe({ scope, segments });
      return;
    }
    throw new Error("Failed to inspect plan target path.", { cause: error });
  }
  await _assertExistingTargetEligible({
    scope,
    relativePath,
    leafPath,
    leafStats,
    presentEligiblePaths,
  });
}

/**
 * Validates that every target in `files` is either an existing eligible
 * regular file or a new path under safe real ancestors without symlinks, hard
 * links, protected components, nested repositories, or non-directory parents.
 */
export async function assertPlanTargets(
  options: Readonly<AssertPlanTargetsOptions>,
): Promise<void> {
  const { scope, files, gitEnv } = options;
  if (files.length === 0) {
    throw new Error("Plan targets must contain at least one file path.");
  }
  if (scope.git.status === "error") {
    throw new Error(scope.git.reason);
  }
  const sourceMode = scope.git.status === "repo" ? "git" : "plain";
  await assertWorkspaceCwdIntact(scope);
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
  const enumeration = await enumerateDetailed({ workspace: scope, gitEnv });
  const presentEligiblePaths = new Set<string>(
    enumeration.paths.filter((relativePath) => {
      return !enumeration.absentPaths.has(relativePath);
    }),
  );
  const nestedRepoChecker = createNestedRepoChecker(gitEnv);
  const collisionTracker = createPathCollisionTracker(scope.isCaseInsensitive);
  for (const relativePath of files) {
    if (collisionTracker.isDuplicateOrRecord(relativePath)) {
      continue;
    }
    await _assertOnePlanTarget({
      scope,
      relativePath,
      presentEligiblePaths,
      nestedRepoChecker,
    });
  }
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await _assertBirdHomeIntactIfPresent(scope);
}
