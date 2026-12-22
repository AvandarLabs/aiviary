import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { discoverGitRoots } from "../../safety/pathsGitHelpers/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { WorkspaceScope } from "../../safety/safety.types.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
  type PrivateRunStorage,
  type PublishedManifest,
  type TreeIdentity,
  type WorkspaceSnapshot,
} from "../checkpoint.types.ts";
import { assertWorkspaceCwdIntact } from "../enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { rescanWorkspace } from "../rescanHelpers.ts";
import {
  createRetainedPathTracker,
  type RetainedPathTracker,
} from "./createRetainedPathTracker.ts";

const _TREE_IDENTITY_VERSION = 1;
const _RUN_DIRECTORY_NAME_PATTERN = /^run-([0-9a-f]{16,64})$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** One deterministic serialized tree-identity row for a workspace file. */
export type TreeRow =
  | readonly [string, "absent"]
  | readonly [string, "present", string, number, string];

/** Options for constructing a read-only `TreeIdentity` scanner. */
export type TreeOptions = {
  workspace: WorkspaceScope;
  storage: Pick<PrivateRunStorage, "runDirectory" | "runDirectoryIdentity">;
  manifest: Readonly<PublishedManifest>;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  baselinePaths: ReadonlySet<string>;
  retainedTracker?: RetainedPathTracker;
};

type ScanTreeContext = {
  runId: string;
  workspace: WorkspaceScope;
  sourceMode: "git" | "plain";
  retainedTracker: RetainedPathTracker;
};

/** Validates `run-<hex>` directory basename and extracts its run ID. */
function _extractRunIdFromDirectory(runDirectory: string): string {
  const match = _RUN_DIRECTORY_NAME_PATTERN.exec(basename(runDirectory));
  if (match === null || match[1] === undefined) {
    throw new Error(
      "Invalid checkpoint run directory basename for workspace tree identity.",
    );
  }
  return match[1];
}

/** Deterministic UTF-16 code-unit comparator independent of host locale. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/**
 * Validates that a declaration digest is a 64-character lowercase SHA-256.
 *
 * Shared by M5 tree identity scans and M6 planning tree scans.
 */
export function assertDeclarationDigest(declarationDigest: string): void {
  if (!_SHA256_HEX_PATTERN.test(declarationDigest)) {
    throw new Error(
      "Workspace tree scan requires a 64-hex SHA-256 declaration digest.",
    );
  }
}

/** Verifies live Git admin directory inodes match captured identities. */
async function _assertGitAdminIdentitiesMatch(
  options: Readonly<{
    workspace: WorkspaceScope;
    adminPaths: readonly string[];
  }>,
): Promise<void> {
  const { workspace, adminPaths } = options;
  if (workspace.gitIdentities.length !== adminPaths.length) {
    throw new Error("Captured Git identity metadata is incomplete.");
  }
  const liveStats = await Promise.all(
    adminPaths.map((adminPath) => {
      return lstat(adminPath, { bigint: true });
    }),
  );
  const allMatch = liveStats.every((entryStats, index) => {
    return (
      !entryStats.isSymbolicLink() &&
      entryStats.isDirectory() &&
      areIdentitiesEqual({
        left: { dev: entryStats.dev, ino: entryStats.ino },
        right: workspace.gitIdentities[index],
      })
    );
  });
  if (!allMatch) {
    throw new Error("Workspace Git directory identity changed unexpectedly.");
  }
}

/** Verifies live Git roots and admin directory identities match capture. */
async function _assertGitRootsMatchCaptured(
  options: Readonly<{
    workspace: WorkspaceScope;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const { workspace, gitEnv } = options;
  if (workspace.git.status !== "repo") {
    throw new Error(
      "Captured Git scope requires repository workspace metadata.",
    );
  }
  const freshGit = await discoverGitRoots(workspace.cwd, gitEnv);
  if (
    freshGit.status !== "repo" ||
    freshGit.topLevel !== workspace.git.topLevel ||
    freshGit.gitDir !== workspace.git.gitDir ||
    freshGit.gitCommonDir !== workspace.git.gitCommonDir
  ) {
    throw new Error("Workspace Git root changed from captured scope.");
  }
  const adminPaths = Array.from(
    new Set([freshGit.gitDir, freshGit.gitCommonDir]),
  );
  await _assertGitAdminIdentitiesMatch({ workspace, adminPaths });
}

/**
 * Verifies canonical cwd identity and live Git or plain scope match capture.
 *
 * Shared by M5 checkpoint tree scans and M6 read-only planning tree scans.
 */
export async function assertCapturedScopeIntact(
  options: Readonly<{
    workspace: WorkspaceScope;
    sourceMode: "git" | "plain";
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const { workspace, sourceMode, gitEnv } = options;
  await assertWorkspaceCwdIntact(workspace);
  if (sourceMode === "git") {
    await _assertGitRootsMatchCaptured({ workspace, gitEnv });
    return;
  }
  if (workspace.git.status !== "none") {
    throw new Error("Captured plain scope requires non-repository metadata.");
  }
  const freshGit = await discoverGitRoots(workspace.cwd, gitEnv);
  if (freshGit.status !== "none") {
    throw new Error("Plain workspace scope changed into or under a Git repo.");
  }
}

/**
 * Converts a verified snapshot into UTF-16 code-unit-sorted serialization rows.
 *
 * Shared by M5 tree identity scans and M6 planning tree scans.
 */
export function buildSortedTreeRowsFromSnapshot(
  snapshot: Readonly<WorkspaceSnapshot>,
): TreeRow[] {
  if (snapshot.incomparablePaths.size > 0) {
    throw new Error(
      "Workspace tree scan encountered excluded or incomparable retained paths.",
    );
  }
  if (snapshot.totalBytes > MAX_CHECKPOINT_BYTES) {
    throw new Error("Workspace tree scan exceeded byte limit.");
  }
  const rows: TreeRow[] = [];
  snapshot.presentFiles.forEach((record, relativePath) => {
    rows.push([
      relativePath,
      "present",
      record.mode,
      record.size,
      record.sha256,
    ]);
  });
  snapshot.absentPaths.forEach((relativePath) => {
    if (snapshot.presentFiles.has(relativePath)) {
      throw new Error(
        "Workspace tree scan encountered conflicting present and absent path.",
      );
    }
    rows.push([relativePath, "absent"]);
  });
  if (rows.length > MAX_CHECKPOINT_FILES) {
    throw new Error("Workspace tree scan exceeded file limit.");
  }
  return rows.sort((left, right) => {
    return _compareCodeUnits(left[0], right[0]);
  });
}

/**
 * Computes the version-1 SHA-256 tree digest from validated inputs and rows.
 *
 * Shared by M5 tree identity scans and M6 planning tree scans without changing
 * M5's byte encoding.
 */
export function hashTreeRows(
  options: Readonly<{
    runId: string;
    workspace: WorkspaceScope;
    sourceMode: "git" | "plain";
    declarationDigest: string;
    rows: readonly TreeRow[];
  }>,
): string {
  const payload = [
    _TREE_IDENTITY_VERSION,
    options.runId,
    options.workspace.cwd,
    options.workspace.cwdIdentity.dev.toString(10),
    options.workspace.cwdIdentity.ino.toString(10),
    options.sourceMode,
    options.declarationDigest,
    options.rows,
  ];
  return createHash("sha256")
    .update(JSON.stringify(payload), "utf8")
    .digest("hex");
}

/** Executes one read-only workspace tree scan and returns its SHA-256 hex. */
async function _scanWorkspaceTree(
  options: Readonly<{ context: ScanTreeContext; declarationDigest: string }>,
): Promise<string> {
  const { context, declarationDigest } = options;
  assertDeclarationDigest(declarationDigest);
  if (context.retainedTracker.hasOverflowed()) {
    throw new Error("Workspace tree identity exceeded retained path limit.");
  }
  await assertCapturedScopeIntact({
    workspace: context.workspace,
    sourceMode: context.sourceMode,
  });
  const snapshot = await rescanWorkspace({
    workspace: context.workspace,
    retainedPaths: context.retainedTracker.snapshotPaths(),
  });
  await assertCapturedScopeIntact({
    workspace: context.workspace,
    sourceMode: context.sourceMode,
  });
  const rows = buildSortedTreeRowsFromSnapshot(snapshot);
  context.retainedTracker.recordSnapshot(snapshot);
  if (context.retainedTracker.hasOverflowed()) {
    throw new Error("Workspace tree identity exceeded retained path limit.");
  }
  return hashTreeRows({
    runId: context.runId,
    workspace: context.workspace,
    sourceMode: context.sourceMode,
    declarationDigest,
    rows,
  });
}

/** Validates `TreeOptions` scope consistency and manifest SHA-256 format. */
function _assertValidTreeOptions(options: Readonly<TreeOptions>): void {
  const { workspace, manifest, sourceMode } = options;
  if (
    (sourceMode === "git" && workspace.git.status !== "repo") ||
    (sourceMode === "plain" && workspace.git.status !== "none")
  ) {
    throw new Error("Captured tree scope contradicts workspace Git metadata.");
  }
  if (!_SHA256_HEX_PATTERN.test(manifest.sha256)) {
    throw new Error(
      "Captured tree identity requires a valid 64-hex manifest SHA-256.",
    );
  }
}

/**
 * Builds a read-only workspace tree identity scanner bound to one captured
 * checkpoint run, without mutating checkpoint progress snapshots, queues, or
 * deltas.
 *
 * Exposed on `Checkpoint.tree` by `capture` for freshness verification.
 */
export function createTreeIdentity(
  options: Readonly<TreeOptions>,
): TreeIdentity {
  _assertValidTreeOptions(options);
  const { workspace, storage, manifest, sourceMode, omissions, baselinePaths } =
    options;
  const runId = _extractRunIdFromDirectory(storage.runDirectory);
  const retainedTracker =
    options.retainedTracker ??
    createRetainedPathTracker({
      isCaseInsensitive: workspace.isCaseInsensitive,
      initialPaths: baselinePaths,
    });
  const scanContext: ScanTreeContext = {
    runId,
    workspace,
    sourceMode,
    retainedTracker,
  };
  return Object.freeze({
    runId,
    runDirectoryIdentity: Object.freeze({
      dev: storage.runDirectoryIdentity.dev,
      ino: storage.runDirectoryIdentity.ino,
    }),
    manifestIdentity: Object.freeze({
      dev: manifest.identity.dev,
      ino: manifest.identity.ino,
    }),
    manifestSha256: manifest.sha256,
    sourceMode,
    omissions: Object.freeze({ ...omissions }),
    scan: (declarationDigest) => {
      return _scanWorkspaceTree({ context: scanContext, declarationDigest });
    },
  });
}
