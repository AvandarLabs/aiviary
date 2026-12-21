import { stat } from "node:fs/promises";
import { parse, resolve } from "node:path";
import { inspectDirectoryGitAdminStatus } from "../pathsGitHelpers/pathsGitHelpers.ts";
import { findProtectedDescendant } from "../pathsWalkHelpers/descendantScanHelpers.ts";
import {
  areIdentitiesEqual,
  arePathsEqual,
  findPiReadCandidateFromPath,
  isPathWithin,
  normalizePiFilePath,
  normalizeShellLiteralPath,
} from "../pathsWalkHelpers/pathLexicalHelpers.ts";
import { walkPathComponents } from "../pathsWalkHelpers/pathsWalkHelpers.ts";
import type {
  PathInputMode,
  ResolvedTargetSnapshot,
  ResolvePathResult,
  TargetClassification,
  Workspace,
} from "../safety.types.ts";

/** Options for component-aware path inspection against a `Workspace`. */
export type MakeWorkspacePathOptions = {
  workspace: Workspace;
  rawPath: string;
  mode: PathInputMode;
  baseDir?: string;
  expandLeadingTilde?: boolean;
};

/**
 * Inspects a pi file path or literal shell path component-by-component against
 * the live filesystem, refusing dangling symlinks, loops, hard-link aliases,
 * and unsafe special entries.
 *
 * Called by `classifyMutationTarget`, `createObservations`, and
 * `bashTargetClassifyHelpers`.
 */
export async function makeWorkspacePathFromInput(
  options: Readonly<MakeWorkspacePathOptions>,
): Promise<ResolvePathResult> {
  const {
    workspace,
    rawPath,
    mode,
    baseDir = workspace.cwd,
    expandLeadingTilde = false,
  } = options;
  const normalized =
    mode === "shell-literal"
      ? normalizeShellLiteralPath({
          rawPath,
          homeDir: workspace.childHome,
          expandLeadingTilde,
        })
      : normalizePiFilePath({ rawPath, homeDir: workspace.childHome });
  if (!normalized.ok) {
    return normalized;
  }
  const effectiveInput =
    mode === "pi-read"
      ? await findPiReadCandidateFromPath(resolve(baseDir, normalized.value))
      : normalized.value;
  return walkPathComponents({
    workspace,
    normalizedInput: effectiveInput,
    baseDir,
    mode,
  });
}

/** Checks whether `target` resolves inside workspace Git metadata dirs. */
function _isInsideWorkspaceGitDir(
  options: Readonly<{ target: ResolvedTargetSnapshot; workspace: Workspace }>,
): boolean {
  const { target, workspace } = options;
  if (workspace.git.status !== "repo") {
    return false;
  }
  const caseInsensitive = target.isCaseInsensitive;
  return (
    isPathWithin({
      parent: workspace.git.gitDir,
      child: target.canonicalPath,
      isCaseInsensitive: caseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.git.gitCommonDir,
      child: target.canonicalPath,
      isCaseInsensitive: caseInsensitive,
    }) ||
    workspace.gitIdentities.some((gitIdentity) => {
      return areIdentitiesEqual({ left: target.identity, right: gitIdentity });
    })
  );
}

/** Checks whether `target` directly mutates a protected root or Git dir. */
function _findDirectProtectionReason(
  options: Readonly<{
    target: ResolvedTargetSnapshot;
    workspace: Workspace;
    allowWorkspaceRoot: boolean;
  }>,
): string | undefined {
  const { target, workspace, allowWorkspaceRoot } = options;
  const isCaseInsensitive = target.isCaseInsensitive;
  const canonical = target.canonicalPath;
  if (
    arePathsEqual({
      left: canonical,
      right: parse(canonical).root,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual({
      left: target.identity,
      right: workspace.rootIdentity,
    })
  ) {
    return "Refused mutation of the filesystem root.";
  }
  if (
    isPathWithin({
      parent: workspace.birdHome,
      child: canonical,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual({
      left: target.identity,
      right: workspace.birdHomeIdentity,
    })
  ) {
    return "Refused mutation inside Magpie home.";
  }
  if (_isInsideWorkspaceGitDir({ target, workspace })) {
    return "Refused mutation of Git metadata.";
  }
  if (
    !allowWorkspaceRoot &&
    (arePathsEqual({
      left: canonical,
      right: workspace.cwd,
      isCaseInsensitive,
    }) ||
      areIdentitiesEqual({
        left: target.identity,
        right: workspace.cwdIdentity,
      }))
  ) {
    return "Refused direct mutation of the workspace root.";
  }
  return undefined;
}

/** Checks whether a destructive target is an ancestor of protected roots. */
async function _findDestructiveAncestorReason(
  options: Readonly<{
    target: ResolvedTargetSnapshot;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<string | undefined> {
  const { target, workspace, gitEnv } = options;
  const caseInsensitive = target.isCaseInsensitive;
  const protectedRoots = [
    workspace.cwd,
    workspace.lexicalCwd,
    workspace.birdHome,
    workspace.childHome,
    workspace.tmpDir,
    ...(workspace.git.status === "repo"
      ? [workspace.git.gitDir, workspace.git.gitCommonDir]
      : []),
  ];
  const isAncestor = protectedRoots.some((protectedRoot) => {
    return isPathWithin({
      parent: target.canonicalPath,
      child: protectedRoot,
      isCaseInsensitive: caseInsensitive,
    });
  });
  if (isAncestor) {
    return "Refused destructive operation on an ancestor of a protected path.";
  }
  if (target.exists && target.isDirectory) {
    const descendant = await findProtectedDescendant({
      dirPath: target.canonicalPath,
      isCaseInsensitive: caseInsensitive,
      gitEnv,
    });
    if (descendant.status === "protected") {
      return `Refused destructive operation containing protected entry ${descendant.protectedName}.`;
    }
    if (descendant.status === "indeterminate") {
      return `Refused destructive operation: ${descendant.reason}`;
    }
  }
  return undefined;
}

/** Checks whether any target resides inside a Git administration directory. */
async function _findGitAdminRefusalReason(
  options: Readonly<{
    target: ResolvedTargetSnapshot;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<string | undefined> {
  const existingDir = options.target.ancestorPath;
  try {
    const dirStats = await stat(existingDir);
    if (!dirStats.isDirectory()) {
      return "Refused mutation: target ancestor is not a directory.";
    }
  } catch {
    return "Refused mutation: unable to verify target Git administration status.";
  }
  const gitAdminStatus = await inspectDirectoryGitAdminStatus(
    existingDir,
    options.gitEnv,
  );
  if (gitAdminStatus.status === "inside") {
    return "Refused mutation inside a Git directory.";
  }
  if (gitAdminStatus.status === "indeterminate") {
    return `Refused mutation: ${gitAdminStatus.reason}`;
  }
  return undefined;
}

/** Options for classifying a candidate mutation target. */
export type ClassifyMutationTargetOptions = {
  workspace: Workspace;
  rawPath: string;
  mode: PathInputMode;
  baseDir?: string;
  expandLeadingTilde?: boolean;
  destructive: boolean;
  allowWorkspaceRoot?: boolean;
  gitEnv?: Record<string, string>;
};

type ClassifyResolvedTargetOptions = {
  resolved: ResolvedTargetSnapshot;
  protectedReason: string | undefined;
  workspace: Workspace;
  destructive: boolean;
  allowWorkspaceRoot: boolean;
  gitEnv: Record<string, string> | undefined;
};

/** Evaluates protection and workspace containment on a resolved target. */
async function _classifyResolvedTarget(
  options: Readonly<ClassifyResolvedTargetOptions>,
): Promise<TargetClassification> {
  const {
    resolved,
    protectedReason,
    workspace,
    destructive,
    allowWorkspaceRoot,
    gitEnv,
  } = options;
  const direct =
    protectedReason ??
    _findDirectProtectionReason({
      target: resolved,
      workspace,
      allowWorkspaceRoot,
    });
  if (direct !== undefined) {
    return { decision: "refuse", reason: direct };
  }
  if (destructive) {
    const ancestor = await _findDestructiveAncestorReason({
      target: resolved,
      workspace,
      gitEnv,
    });
    if (ancestor !== undefined) {
      return { decision: "refuse", reason: ancestor };
    }
  }
  const gitAdminReason = await _findGitAdminRefusalReason({
    target: resolved,
    gitEnv,
  });
  if (gitAdminReason !== undefined) {
    return { decision: "refuse", reason: gitAdminReason };
  }
  if (!resolved.isWithinWorkspace || !resolved.isLexicallyWithinWorkspace) {
    return {
      decision: "confirm",
      reason: "Target is outside the workspace.",
      target: resolved,
    };
  }
  return { decision: "allow", target: resolved };
}

/**
 * Classifies one mutation target as `refuse`, `confirm` (outside workspace),
 * or `allow` (ordinary inside-workspace target).
 *
 * Called by `authorize`, `bashTargetClassifyHelpers`, and
 * `gitActionClassifyHelpers`.
 */
export async function classifyMutationTarget(
  options: Readonly<ClassifyMutationTargetOptions>,
): Promise<TargetClassification> {
  const resolved = await makeWorkspacePathFromInput({
    workspace: options.workspace,
    rawPath: options.rawPath,
    mode: options.mode,
    baseDir: options.baseDir,
    expandLeadingTilde: options.expandLeadingTilde,
  });
  if (!resolved.ok) {
    return { decision: "refuse", reason: resolved.reason };
  }
  return _classifyResolvedTarget({
    resolved: resolved.target,
    protectedReason: resolved.protectedReason,
    workspace: options.workspace,
    destructive: options.destructive,
    allowWorkspaceRoot: options.allowWorkspaceRoot ?? false,
    gitEnv: options.gitEnv,
  });
}

/**
 * Verifies that a target snapshot did not drift during confirmation waits.
 *
 * Called by `authorize` and `bashAuthorizeHelpers` before admitting a confirmed
 * mutation.
 */
export function isTargetSnapshotUnchanged(
  options: Readonly<{
    before: ResolvedTargetSnapshot;
    after: ResolvedTargetSnapshot;
  }>,
): boolean {
  const { before, after } = options;
  if (
    before.canonicalPath !== after.canonicalPath ||
    before.exists !== after.exists ||
    before.isDirectory !== after.isDirectory ||
    before.isFile !== after.isFile ||
    before.isSymlink !== after.isSymlink
  ) {
    return false;
  }
  return before.exists
    ? areIdentitiesEqual({ left: before.identity, right: after.identity })
    : areIdentitiesEqual({
        left: before.ancestorIdentity,
        right: after.ancestorIdentity,
      });
}
