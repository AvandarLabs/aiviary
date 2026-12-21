import { parse } from "node:path";
import {
  discoverGitRoots,
  discoverGitWorktreeRoot,
} from "../pathsGitHelpers/pathsGitHelpers.ts";
import {
  areIdentitiesEqual,
  arePathsEqual,
  isPathWithin,
} from "../pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  ResolvedTargetSnapshot,
  ShellAction,
  Workspace,
} from "../safety.types.ts";
import {
  classifyMutationTarget,
  makeWorkspacePathFromInput,
} from "../workspacePathHelpers/workspacePathHelpers.ts";
import type { BashClassification } from "./bashTargetClassifyHelpers.ts";

/** Options for classifying a guarded Git subcommand action. */
export type ClassifyGitActionOptions = {
  action: ShellAction;
  baseDir: string;
  baseSnapshot: ResolvedTargetSnapshot | undefined;
  workspace: Workspace;
  gitEnv?: Record<string, string>;
};

/** Checks that a resolved Git root is neither fs root nor Magpie home. */
function _isProtectedGitRootTarget(
  options: Readonly<{ target: ResolvedTargetSnapshot; workspace: Workspace }>,
): boolean {
  const { target, workspace } = options;
  const isCaseInsensitive = target.isCaseInsensitive;
  const canonical = target.canonicalPath;
  const isFsRoot =
    arePathsEqual({
      left: canonical,
      right: parse(canonical).root,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual({
      left: target.identity,
      right: workspace.rootIdentity,
    });
  const isBirdHome =
    isPathWithin({
      parent: workspace.birdHome,
      child: canonical,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual({
      left: target.identity,
      right: workspace.birdHomeIdentity,
    });
  return isFsRoot || isBirdHome;
}

/** Validates a Git root and returns its live snapshot if safe. */
async function _buildSafeGitRootSnapshot(
  options: Readonly<{
    rootPath: string;
    workspace: Workspace;
    blockedLabel: string;
  }>,
): Promise<
  { ok: true; snapshot: ResolvedTargetSnapshot } | { ok: false; reason: string }
> {
  const { rootPath, workspace, blockedLabel } = options;
  const resolvedRoot = await makeWorkspacePathFromInput({
    workspace,
    rawPath: rootPath,
    mode: "shell-literal",
  });
  if (
    !resolvedRoot.ok ||
    resolvedRoot.protectedReason !== undefined ||
    !resolvedRoot.target.exists ||
    !resolvedRoot.target.isDirectory ||
    _isProtectedGitRootTarget({ target: resolvedRoot.target, workspace })
  ) {
    return {
      ok: false,
      reason: `Blocked ${blockedLabel}: repository root is protected or unsafe.`,
    };
  }
  return { ok: true, snapshot: resolvedRoot.target };
}

/** Validates the worktree root for `git reset --hard`. */
async function _classifyGitResetHardAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace, gitEnv } = options;
  const worktree = await discoverGitWorktreeRoot(baseDir, gitEnv);
  if (worktree.status !== "worktree") {
    return {
      decision: "refuse",
      reason:
        "Blocked git reset --hard: effective Git worktree root could not be determined unambiguously.",
    };
  }
  const safeRoot = await _buildSafeGitRootSnapshot({
    rootPath: worktree.topLevel,
    workspace,
    blockedLabel: "git reset --hard",
  });
  if (!safeRoot.ok) {
    return { decision: "refuse", reason: safeRoot.reason };
  }
  const snapshots = [
    safeRoot.snapshot,
    ...(baseSnapshot !== undefined ? [baseSnapshot] : []),
  ];
  return {
    decision: "confirm",
    operations: [
      {
        action: action.label,
        targetDisplay: safeRoot.snapshot.canonicalPath,
        snapshots,
      },
    ],
    snapshots,
  };
}

/** Builds remote/ref and repo root confirmation for guarded `git push`. */
async function _classifyGitForcePushAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace, gitEnv } = options;
  if (action.target === undefined || action.target.trim() === "") {
    return {
      decision: "refuse",
      reason:
        "Blocked git push: remote target cannot be displayed unambiguously.",
    };
  }
  const gitInfo = await discoverGitRoots(baseDir, gitEnv);
  if (gitInfo.status === "error") {
    return {
      decision: "refuse",
      reason:
        "Blocked git push: repository context could not be determined unambiguously.",
    };
  }
  const rootSnapshot =
    gitInfo.status === "repo"
      ? await _buildSafeGitRootSnapshot({
          rootPath: gitInfo.topLevel,
          workspace,
          blockedLabel: "git push",
        })
      : undefined;
  if (rootSnapshot !== undefined && !rootSnapshot.ok) {
    return { decision: "refuse", reason: rootSnapshot.reason };
  }
  const repoDisplay =
    rootSnapshot !== undefined ? rootSnapshot.snapshot.canonicalPath : baseDir;
  const snapshots = [
    ...(rootSnapshot !== undefined ? [rootSnapshot.snapshot] : []),
    ...(baseSnapshot !== undefined ? [baseSnapshot] : []),
  ];
  return {
    decision: "confirm",
    operations: [
      {
        action: action.label,
        targetDisplay: `${action.target} (${repoDisplay})`,
        snapshots,
      },
    ],
    snapshots,
  };
}

/**
 * Classifies a guarded Git subcommand action (`reset`, `clean`, `push`).
 *
 * Called by `bashAuthorizeHelpers`.
 */
export async function classifyGitAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace, gitEnv } = options;
  if (action.cwdOverride !== undefined) {
    const dirCheck = await classifyMutationTarget({
      workspace,
      rawPath: action.cwdOverride,
      mode: "shell-literal",
      expandLeadingTilde: action.cwdOverrideUnquotedTilde ?? false,
      destructive: false,
      allowWorkspaceRoot: true,
      gitEnv,
    });
    if (dirCheck.decision === "refuse") {
      return { decision: "refuse", reason: dirCheck.reason };
    }
  }
  if (action.kind === "git-reset-hard") {
    return _classifyGitResetHardAction(options);
  }
  if (action.kind === "git-force-push") {
    return _classifyGitForcePushAction(options);
  }
  const snapshots = baseSnapshot !== undefined ? [baseSnapshot] : [];
  return {
    decision: "confirm",
    operations: [{ action: action.label, targetDisplay: baseDir, snapshots }],
    snapshots,
  };
}
