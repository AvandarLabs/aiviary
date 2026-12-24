import {
  assertWorkspaceCwdIntact,
  createPathCollisionTracker,
  validateRelativePathSegments,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { rescanWorkspace } from "../../guards/checkpoint/rescanHelpers.ts";
import { assertValidStorageId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { createRetainedPathTracker } from "../../guards/checkpoint/treeIdentity/createRetainedPathTracker.ts";
import {
  assertCapturedScopeIntact,
  assertDeclarationDigest,
  buildSortedTreeRowsFromSnapshot,
  compareCodeUnits,
  hashTreeRows,
  type TreeRow,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { createWorkspaceCwdScope } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import { assertBirdHomeIntactIfPresent } from "../sharedHelpers/birdHomeHelpers.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  AssertPlanTargetsOptions,
  CreatePlanningScopeOptions,
  EligiblePathListing,
  PlanTreeGitBinding,
  ScanPlanTreeOptions,
  TreeBinding,
} from "./workspace.types.ts";
import {
  assertNoRootOverlap,
  assertPlanningCwdGitValid,
  createAndVerifyScopeHome,
} from "./workspaceHomeBoundaryHelpers.ts";
import {
  getRequestedBirdHome,
  inspectRequestedHome,
} from "./workspaceHomePrefixHelpers.ts";
import { validatePlanTargets } from "./validatePlanTargets.ts";

export type {
  AssertPlanTargetsOptions,
  CreatePlanningScopeOptions,
  EligiblePathListing,
  PlanTreeGitBinding,
  ScanPlanTreeOptions,
  TreeBinding,
} from "./workspace.types.ts";

/** Maximum UTF-8 byte length for a bounded eligible path listing (16 KiB). */
export const MAX_PLAN_PATH_LISTING_BYTES = 16_384;

/**
 * Builds a deterministic UTF-16 code-unit sorted listing of lexically readable
 * whole eligible names fitting within `maxBytes` UTF-8 bytes (default 16 KiB).
 *
 * Filters names through `isSafePlanningRelativePath` before budgeting so
 * unreadable names never consume listing space and are counted separately in
 * `excludedCount` while `omittedCount` counts readable names past the byte cap.
 */
export function createEligibleListingFromPaths(
  options: Readonly<{ paths: readonly string[]; maxBytes?: number }>,
): EligiblePathListing {
  const { paths, maxBytes = MAX_PLAN_PATH_LISTING_BYTES } = options;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error("Path listing byte limit must be a non-negative integer.");
  }
  const uniquePaths = Array.from(new Set(paths));
  const readableSorted = uniquePaths
    .filter(isSafePlanningRelativePath)
    .sort(compareCodeUnits);
  const excludedCount = uniquePaths.length - readableSorted.length;
  const included: string[] = [];
  let byteLength = 0;
  readableSorted.some((relativePath) => {
    const separatorBytes = included.length === 0 ? 0 : 1;
    const entryBytes = Buffer.byteLength(relativePath, "utf8");
    if (byteLength + separatorBytes + entryBytes > maxBytes) {
      return true;
    }
    included.push(relativePath);
    byteLength += separatorBytes + entryBytes;
    return false;
  });
  return {
    paths: included,
    omittedCount: readableSorted.length - included.length,
    excludedCount,
    totalCount: readableSorted.length,
    byteLength,
  };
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
  assertPlanningCwdGitValid(cwdScope);
  const normalizedHome = getRequestedBirdHome(options);
  const inspectedHome = await inspectRequestedHome({
    normalizedHome,
    gitEnv: options.gitEnv,
  });
  await assertNoRootOverlap({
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
  return createAndVerifyScopeHome({
    cwdScope,
    inspectedHome,
    gitEnv: options.gitEnv,
  });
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
    identities: scope.gitIdentities.map(createDecimalIdentityFromFileIdentity),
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
    cwdIdentity: createDecimalIdentityFromFileIdentity(scope.cwdIdentity),
    sourceMode,
    declarationDigest,
    git: _buildPlanTreeGitBinding(scope),
    digest,
    initialPaths,
    presentPaths,
    omissions: { ...omissions },
    pathListing: createEligibleListingFromPaths({ paths: presentPaths }),
  };
}

/**
 * Performs a read-only workspace scan pinned to `scope`, `runId`, and
 * `declarationDigest`, sharing checkpoint tree identity's sorted row encoding
 * and SHA-256 digest without writing checkpoints or ledgers.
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
  await assertBirdHomeIntactIfPresent(scope);
  const snapshot = await rescanWorkspace({
    workspace: scope,
    retainedPaths: retainedTracker.snapshotPaths(),
    gitEnv,
  });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await assertBirdHomeIntactIfPresent(scope);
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
  await assertBirdHomeIntactIfPresent(scope);
  await validatePlanTargets({ scope, files, gitEnv });
  await assertCapturedScopeIntact({ workspace: scope, sourceMode, gitEnv });
  await assertBirdHomeIntactIfPresent(scope);
}
