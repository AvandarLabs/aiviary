import { posix } from "node:path";
import type {
  ResolvedTargetSnapshot,
  ShellAction,
  ShellSourceOperand,
  Workspace,
} from "../safety.types.ts";
import {
  classifyMutationTarget,
  makeWorkspacePathFromInput,
} from "../workspacePathHelpers/workspacePathHelpers.ts";

/** One confirmable bash operation and its target snapshots for revalidation. */
export type ConfirmableOperation = {
  action: string;
  targetDisplay: string;
  snapshots: ResolvedTargetSnapshot[];
};

/** Result of classifying a shell action or compound bash command. */
export type BashClassification =
  | { decision: "refuse"; reason: string }
  | { decision: "allow"; snapshots: ResolvedTargetSnapshot[] }
  | {
      decision: "confirm";
      operations: ConfirmableOperation[];
      snapshots: ResolvedTargetSnapshot[];
    };

/** Non-refused bash classification carrying snapshots for revalidation. */
export type AllowedOrConfirmBash = Exclude<
  BashClassification,
  { decision: "refuse" }
>;

/**
 * Builds the effective base directory for a shell action from `cd`, `env -C`,
 * `sudo -D`, or `git -C`.
 *
 * Called by `bashAuthorizeHelpers` before classifying a shell action.
 */
export async function buildActionBaseDir(
  options: Readonly<{ action: ShellAction; workspace: Workspace }>,
): Promise<
  | { ok: true; baseDir: string; snapshot?: ResolvedTargetSnapshot }
  | { ok: false; reason: string }
> {
  const { action, workspace } = options;
  if (action.cwdOverride === undefined) {
    return { ok: true, baseDir: workspace.cwd };
  }
  const resolved = await makeWorkspacePathFromInput({
    workspace,
    rawPath: action.cwdOverride,
    mode: "shell-literal",
    expandLeadingTilde: action.cwdOverrideUnquotedTilde ?? false,
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  if (resolved.protectedReason !== undefined) {
    return { ok: false, reason: resolved.protectedReason };
  }
  if (resolved.target.exists && !resolved.target.isDirectory) {
    return {
      ok: false,
      reason: "Working directory target is not a directory.",
    };
  }
  return {
    ok: true,
    baseDir: resolved.target.canonicalPath,
    snapshot: resolved.target,
  };
}

/** Options for classifying one concrete shell target path. */
export type ClassifySingleTargetOptions = {
  action: ShellAction;
  rawPath: string;
  baseDir: string;
  expandLeadingTilde: boolean;
  workspace: Workspace;
  forceExternalConfirm: boolean;
  gitEnv?: Record<string, string>;
};

/**
 * Classifies one concrete shell target path into refuse, confirm, or allow.
 *
 * Called by `bashAuthorizeHelpers` and `classifyTransferDestAction`.
 */
export async function classifySingleTargetAction(
  options: Readonly<ClassifySingleTargetOptions>,
): Promise<BashClassification> {
  const { action, rawPath, baseDir, expandLeadingTilde, workspace, gitEnv } =
    options;
  const result = await classifyMutationTarget({
    workspace,
    rawPath,
    mode: "shell-literal",
    baseDir,
    expandLeadingTilde,
    destructive: action.destructive,
    gitEnv,
  });
  if (result.decision === "refuse") {
    return { decision: "refuse", reason: result.reason };
  }
  const needsConfirm =
    result.decision === "confirm" ||
    action.alwaysConfirm ||
    options.forceExternalConfirm;
  if (!needsConfirm) {
    return { decision: "allow", snapshots: [result.target] };
  }
  const actionLabel =
    result.decision === "confirm" && !action.alwaysConfirm
      ? `${action.label} outside workspace`
      : action.label;
  return {
    decision: "confirm",
    operations: [
      {
        action: actionLabel,
        targetDisplay: result.target.canonicalPath,
        snapshots: [result.target],
      },
    ],
    snapshots: [result.target],
  };
}

/** Classifies one source operand copied or moved into a directory target. */
async function _classifyImplicitChildSource(
  options: Readonly<{
    action: ShellAction;
    source: ShellSourceOperand;
    destTarget: ResolvedTargetSnapshot;
    workspace: Workspace;
    forceExternal: boolean;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<BashClassification> {
  const { action, source, destTarget, workspace, forceExternal, gitEnv } =
    options;
  if (source.hasExpansion) {
    return {
      decision: "refuse",
      reason: `Blocked ${action.label}: unresolved source for directory destination.`,
    };
  }
  const stripped = source.value.replace(/\/+$/, "");
  const childRelative =
    action.preserveParentsFlag === true
      ? stripped.replace(/^\/+/, "")
      : posix.basename(stripped);
  if (childRelative === "" || childRelative === "." || childRelative === "..") {
    return {
      decision: "refuse",
      reason: `Blocked ${action.label}: ambiguous source path for directory destination.`,
    };
  }
  return classifySingleTargetAction({
    action,
    rawPath: childRelative,
    baseDir: destTarget.canonicalPath,
    expandLeadingTilde: false,
    workspace,
    forceExternalConfirm: forceExternal,
    gitEnv,
  });
}

/** Classifies each implicit child created under an existing `cp`/`mv` dir. */
async function _classifyImplicitChildren(
  options: Readonly<{
    action: ShellAction;
    destTarget: ResolvedTargetSnapshot;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<BashClassification> {
  const { action, destTarget, workspace, gitEnv } = options;
  const operations: ConfirmableOperation[] = [];
  const snapshots: ResolvedTargetSnapshot[] = [];
  const forceExternal = !destTarget.isLexicallyWithinWorkspace;
  for (const source of action.sources ?? []) {
    const childResult = await _classifyImplicitChildSource({
      action,
      source,
      destTarget,
      workspace,
      forceExternal,
      gitEnv,
    });
    if (childResult.decision === "refuse") {
      return childResult;
    }
    snapshots.push(...childResult.snapshots);
    if (childResult.decision === "confirm") {
      operations.push(...childResult.operations);
    }
  }
  return operations.length > 0
    ? { decision: "confirm", operations, snapshots }
    : { decision: "allow", snapshots };
}

/** Determines whether a `cp` or `mv` destination operates in directory mode. */
function _isTransferDirectoryMode(
  options: Readonly<{
    action: ShellAction;
    rawDest: string;
    destTarget: ResolvedTargetSnapshot;
  }>,
): boolean {
  const { action, rawDest, destTarget } = options;
  if (action.noTargetDirectoryFlag === true) {
    return false;
  }
  const isDotDir =
    rawDest === "." ||
    rawDest === ".." ||
    rawDest.endsWith("/.") ||
    rawDest.endsWith("/..");
  return (
    action.targetDirectoryFlag === true ||
    (action.sources?.length ?? 0) > 1 ||
    rawDest.endsWith("/") ||
    isDotDir ||
    (destTarget.exists && destTarget.isDirectory)
  );
}

/** Classifies a directory-mode `cp` or `mv` destination and its children. */
async function _classifyTransferDirDest(
  options: Readonly<{
    action: ShellAction;
    rawDest: string;
    baseDir: string;
    expandTilde: boolean;
    destTarget: ResolvedTargetSnapshot;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<BashClassification> {
  const destDirect = await classifyMutationTarget({
    workspace: options.workspace,
    rawPath: options.rawDest,
    mode: "shell-literal",
    baseDir: options.baseDir,
    expandLeadingTilde: options.expandTilde,
    destructive: false,
    allowWorkspaceRoot: true,
    gitEnv: options.gitEnv,
  });
  if (destDirect.decision === "refuse") {
    return { decision: "refuse", reason: destDirect.reason };
  }
  const childrenResult = await _classifyImplicitChildren({
    action: options.action,
    destTarget: options.destTarget,
    workspace: options.workspace,
    gitEnv: options.gitEnv,
  });
  if (childrenResult.decision === "refuse") {
    return childrenResult;
  }
  return {
    ...childrenResult,
    snapshots: [destDirect.target, ...childrenResult.snapshots],
  };
}

/**
 * Classifies implicit child paths for `cp` or `mv` targeting a directory.
 *
 * Called by `bashAuthorizeHelpers` for `copy-dest` and `move-dest` actions.
 */
export async function classifyTransferDestAction(
  options: Readonly<{
    action: ShellAction;
    baseDir: string;
    workspace: Workspace;
    gitEnv?: Record<string, string>;
  }>,
): Promise<BashClassification> {
  const { action, baseDir, workspace, gitEnv } = options;
  const rawDest = action.target ?? "";
  const expandTilde = action.targetUnquotedTilde ?? false;
  const destResolved = await makeWorkspacePathFromInput({
    workspace,
    rawPath: rawDest,
    mode: "shell-literal",
    baseDir,
    expandLeadingTilde: expandTilde,
  });
  if (!destResolved.ok) {
    return { decision: "refuse", reason: destResolved.reason };
  }
  if (destResolved.protectedReason !== undefined) {
    return { decision: "refuse", reason: destResolved.protectedReason };
  }
  if (
    !_isTransferDirectoryMode({
      action,
      rawDest,
      destTarget: destResolved.target,
    })
  ) {
    return classifySingleTargetAction({
      action,
      rawPath: rawDest,
      baseDir,
      expandLeadingTilde: expandTilde,
      workspace,
      forceExternalConfirm: false,
      gitEnv,
    });
  }
  return _classifyTransferDirDest({
    action,
    rawDest,
    baseDir,
    expandTilde,
    destTarget: destResolved.target,
    workspace,
    gitEnv,
  });
}
