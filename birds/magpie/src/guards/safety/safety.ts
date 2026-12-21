import { parse, posix } from "node:path";
import { z } from "zod";
import {
  classifyMutationTarget,
  discoverGitRoots,
  isPathWithin,
  isTargetSnapshotUnchanged,
  resolveWorkspacePath,
} from "./paths.ts";
import { discoverGitWorktreeRoot } from "./pathsGitHelpers.ts";
import { areIdentitiesEqual, arePathsEqual } from "./pathsResolverHelpers.ts";
import type {
  Admission,
  AuthorizeOptions,
  ResolvedTargetSnapshot,
  RevalidationResult,
  ShellAction,
  ShellSourceOperand,
  Workspace,
} from "./safety.types.ts";
import {
  checkGuardLiveness,
  requestOperationConfirm,
} from "./safetyConfirmHelpers.ts";
import { parseShellActions } from "./shellActions.ts";

export type { Admission, AuthorizeOptions, RevalidationResult };

const _FILE_TOOL_INPUT_SCHEMA = z.looseObject({
  path: z.string(),
});

const _BASH_TOOL_INPUT_SCHEMA = z.looseObject({
  command: z.string(),
});

type ConfirmableOperation = {
  action: string;
  targetDisplay: string;
  snapshots: ResolvedTargetSnapshot[];
};

type BashClassification =
  | { decision: "refuse"; reason: string }
  | { decision: "allow"; snapshots: ResolvedTargetSnapshot[] }
  | {
      decision: "confirm";
      operations: ConfirmableOperation[];
      snapshots: ResolvedTargetSnapshot[];
    };

type AllowedOrConfirmBash = Exclude<BashClassification, { decision: "refuse" }>;

/** Resolves a shell `cwdOverride` from `cd`, `env -C`, `sudo -D`, `git -C`. */
async function _resolveActionBaseDir(
  action: Readonly<ShellAction>,
  workspace: Readonly<Workspace>,
): Promise<
  | { ok: true; baseDir: string; snapshot?: ResolvedTargetSnapshot }
  | { ok: false; reason: string }
> {
  if (action.cwdOverride === undefined) {
    return { ok: true, baseDir: workspace.cwd };
  }
  const resolved = await resolveWorkspacePath({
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

type ClassifySingleTargetOptions = {
  action: Readonly<ShellAction>;
  rawPath: string;
  baseDir: string;
  expandLeadingTilde: boolean;
  workspace: Readonly<Workspace>;
  forceExternalConfirm: boolean;
};

/** Classifies one concrete shell target path into refuse, confirm, or allow. */
async function _classifySingleTargetAction(
  options: Readonly<ClassifySingleTargetOptions>,
): Promise<BashClassification> {
  const { action, rawPath, baseDir, expandLeadingTilde, workspace } = options;
  const result = await classifyMutationTarget({
    workspace,
    rawPath,
    mode: "shell-literal",
    baseDir,
    expandLeadingTilde,
    destructive: action.destructive,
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

type ClassifyImplicitChildOptions = {
  action: Readonly<ShellAction>;
  source: Readonly<ShellSourceOperand>;
  destTarget: Readonly<ResolvedTargetSnapshot>;
  workspace: Readonly<Workspace>;
  forceExternal: boolean;
};

/** Classifies one source operand copied or moved into a directory target. */
async function _classifyImplicitChildSource(
  options: Readonly<ClassifyImplicitChildOptions>,
): Promise<BashClassification> {
  const { action, source, destTarget, workspace, forceExternal } = options;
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
  return _classifySingleTargetAction({
    action,
    rawPath: childRelative,
    baseDir: destTarget.canonicalPath,
    expandLeadingTilde: false,
    workspace,
    forceExternalConfirm: forceExternal,
  });
}

/** Classifies each implicit child created under an existing `cp`/`mv` dir. */
async function _classifyImplicitChildren(
  options: Readonly<{
    action: Readonly<ShellAction>;
    destTarget: Readonly<ResolvedTargetSnapshot>;
    workspace: Readonly<Workspace>;
  }>,
): Promise<BashClassification> {
  const { action, destTarget, workspace } = options;
  const operations: ConfirmableOperation[] = [];
  const snapshots: ResolvedTargetSnapshot[] = [];
  const sources = action.sources ?? [];
  const forceExternal = !destTarget.isLexicallyWithinWorkspace;

  return sources.reduce<Promise<BashClassification>>(
    async (previous, source) => {
      const accumulated = await previous;
      if (accumulated.decision === "refuse") {
        return accumulated;
      }
      const childResult = await _classifyImplicitChildSource({
        action,
        source,
        destTarget,
        workspace,
        forceExternal,
      });
      if (childResult.decision === "refuse") {
        return childResult;
      }
      snapshots.push(...childResult.snapshots);
      if (childResult.decision === "confirm") {
        operations.push(...childResult.operations);
      }
      return operations.length > 0
        ? { decision: "confirm", operations, snapshots }
        : { decision: "allow", snapshots };
    },
    Promise.resolve({ decision: "allow", snapshots }),
  );
}

/** Determines whether a `cp` or `mv` destination operates in directory mode. */
function _isTransferDirectoryMode(
  action: Readonly<ShellAction>,
  rawDest: string,
  destTarget: Readonly<ResolvedTargetSnapshot>,
): boolean {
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

type ClassifyTransferDirDestOptions = {
  action: Readonly<ShellAction>;
  rawDest: string;
  baseDir: string;
  expandTilde: boolean;
  destTarget: Readonly<ResolvedTargetSnapshot>;
  workspace: Readonly<Workspace>;
};

/** Classifies a directory-mode `cp` or `mv` destination and its children. */
async function _classifyTransferDirDest(
  options: Readonly<ClassifyTransferDirDestOptions>,
): Promise<BashClassification> {
  const destDirect = await classifyMutationTarget({
    workspace: options.workspace,
    rawPath: options.rawDest,
    mode: "shell-literal",
    baseDir: options.baseDir,
    expandLeadingTilde: options.expandTilde,
    destructive: false,
    allowWorkspaceRoot: true,
  });
  if (destDirect.decision === "refuse") {
    return { decision: "refuse", reason: destDirect.reason };
  }
  const childrenResult = await _classifyImplicitChildren({
    action: options.action,
    destTarget: options.destTarget,
    workspace: options.workspace,
  });
  if (childrenResult.decision === "refuse") {
    return childrenResult;
  }
  return {
    ...childrenResult,
    snapshots: [destDirect.target, ...childrenResult.snapshots],
  };
}

/** Resolves implicit child paths for `cp` or `mv` targeting a directory. */
async function _classifyTransferDestAction(
  options: Readonly<{
    action: Readonly<ShellAction>;
    baseDir: string;
    workspace: Readonly<Workspace>;
  }>,
): Promise<BashClassification> {
  const { action, baseDir, workspace } = options;
  const rawDest = action.target ?? "";
  const expandTilde = action.targetUnquotedTilde ?? false;
  const destResolved = await resolveWorkspacePath({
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
  if (!_isTransferDirectoryMode(action, rawDest, destResolved.target)) {
    return _classifySingleTargetAction({
      action,
      rawPath: rawDest,
      baseDir,
      expandLeadingTilde: expandTilde,
      workspace,
      forceExternalConfirm: false,
    });
  }
  return _classifyTransferDirDest({
    action,
    rawDest,
    baseDir,
    expandTilde,
    destTarget: destResolved.target,
    workspace,
  });
}

type ClassifyGitActionOptions = {
  action: Readonly<ShellAction>;
  baseDir: string;
  baseSnapshot: ResolvedTargetSnapshot | undefined;
  workspace: Readonly<Workspace>;
};

/** Checks that a resolved Git root is neither fs root nor Magpie home. */
function _isProtectedGitRootTarget(
  target: Readonly<ResolvedTargetSnapshot>,
  workspace: Readonly<Workspace>,
): boolean {
  const isCaseInsensitive = target.isCaseInsensitive;
  const canonical = target.canonicalPath;
  const isFsRoot =
    arePathsEqual({
      left: canonical,
      right: parse(canonical).root,
      isCaseInsensitive,
    }) || areIdentitiesEqual(target.identity, workspace.rootIdentity);
  const isBirdHome =
    isPathWithin({
      parent: workspace.birdHome,
      child: canonical,
      isCaseInsensitive,
    }) || areIdentitiesEqual(target.identity, workspace.birdHomeIdentity);
  return isFsRoot || isBirdHome;
}

/** Resolves a Git root and verifies it is neither protected nor unsafe. */
async function _resolveSafeGitRootSnapshot(
  rootPath: string,
  workspace: Readonly<Workspace>,
  blockedLabel: string,
): Promise<
  { ok: true; snapshot: ResolvedTargetSnapshot } | { ok: false; reason: string }
> {
  const resolvedRoot = await resolveWorkspacePath({
    workspace,
    rawPath: rootPath,
    mode: "shell-literal",
  });
  if (
    !resolvedRoot.ok ||
    resolvedRoot.protectedReason !== undefined ||
    !resolvedRoot.target.exists ||
    !resolvedRoot.target.isDirectory ||
    _isProtectedGitRootTarget(resolvedRoot.target, workspace)
  ) {
    return {
      ok: false,
      reason: `Blocked ${blockedLabel}: repository root is protected or unsafe.`,
    };
  }
  return { ok: true, snapshot: resolvedRoot.target };
}

/** Resolves and validates the worktree root for `git reset --hard`. */
async function _classifyGitResetHardAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace } = options;
  const worktree = await discoverGitWorktreeRoot(baseDir);
  if (worktree.status !== "worktree") {
    return {
      decision: "refuse",
      reason:
        "Blocked git reset --hard: effective Git worktree root could not be determined unambiguously.",
    };
  }
  const safeRoot = await _resolveSafeGitRootSnapshot(
    worktree.topLevel,
    workspace,
    "git reset --hard",
  );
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

/** Resolves explicit remote/ref and repo root for guarded `git push`. */
async function _classifyGitForcePushAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace } = options;
  if (action.target === undefined || action.target.trim() === "") {
    return {
      decision: "refuse",
      reason:
        "Blocked git push: remote target cannot be displayed unambiguously.",
    };
  }
  const gitInfo = await discoverGitRoots(baseDir);
  if (gitInfo.status === "error") {
    return {
      decision: "refuse",
      reason:
        "Blocked git push: repository context could not be determined unambiguously.",
    };
  }
  const snapshots = baseSnapshot !== undefined ? [baseSnapshot] : [];
  let repoDisplay = baseDir;
  if (gitInfo.status === "repo") {
    const safeRoot = await _resolveSafeGitRootSnapshot(
      gitInfo.topLevel,
      workspace,
      "git push",
    );
    if (!safeRoot.ok) {
      return { decision: "refuse", reason: safeRoot.reason };
    }
    repoDisplay = safeRoot.snapshot.canonicalPath;
    snapshots.unshift(safeRoot.snapshot);
  }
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

/** Classifies a guarded Git subcommand action (`reset`, `clean`, `push`). */
async function _classifyGitAction(
  options: Readonly<ClassifyGitActionOptions>,
): Promise<BashClassification> {
  const { action, baseDir, baseSnapshot, workspace } = options;
  if (action.cwdOverride !== undefined) {
    const dirCheck = await classifyMutationTarget({
      workspace,
      rawPath: action.cwdOverride,
      mode: "shell-literal",
      expandLeadingTilde: action.cwdOverrideUnquotedTilde ?? false,
      destructive: false,
      allowWorkspaceRoot: true,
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
    operations: [
      {
        action: action.label,
        targetDisplay: baseDir,
        snapshots,
      },
    ],
    snapshots,
  };
}

/** Prepends an optional working-directory snapshot to a bash classification. */
function _prependBaseSnapshot(
  classification: BashClassification,
  baseSnapshot: ResolvedTargetSnapshot | undefined,
): BashClassification {
  if (classification.decision === "refuse" || baseSnapshot === undefined) {
    return classification;
  }
  return {
    ...classification,
    snapshots: [baseSnapshot, ...classification.snapshots],
  };
}

/** Classifies a non-Git `ShellAction` once its base directory is resolved. */
async function _classifyNonGitShellAction(
  options: Readonly<{
    action: Readonly<ShellAction>;
    baseDir: string;
    workspace: Readonly<Workspace>;
  }>,
): Promise<BashClassification> {
  const { action, baseDir, workspace } = options;
  if (action.kind === "copy-dest" || action.kind === "move-dest") {
    return _classifyTransferDestAction({ action, baseDir, workspace });
  }
  if (action.target === undefined) {
    return { decision: "allow", snapshots: [] };
  }
  return _classifySingleTargetAction({
    action,
    rawPath: action.target,
    baseDir,
    expandLeadingTilde: action.targetUnquotedTilde ?? false,
    workspace,
    forceExternalConfirm: false,
  });
}

/** Classifies a single `ShellAction` returned by `parseShellActions`. */
async function _classifyShellAction(
  action: Readonly<ShellAction>,
  workspace: Readonly<Workspace>,
): Promise<BashClassification> {
  if (action.kind === "unresolved") {
    return {
      decision: "refuse",
      reason: action.reason ?? `Blocked unresolved ${action.label}.`,
    };
  }
  const base = await _resolveActionBaseDir(action, workspace);
  if (!base.ok) {
    return { decision: "refuse", reason: base.reason };
  }
  if (
    action.kind === "git-reset-hard" ||
    action.kind === "git-clean-force" ||
    action.kind === "git-force-push"
  ) {
    return _classifyGitAction({
      action,
      baseDir: base.baseDir,
      baseSnapshot: base.snapshot,
      workspace,
    });
  }
  return _prependBaseSnapshot(
    await _classifyNonGitShellAction({
      action,
      baseDir: base.baseDir,
      workspace,
    }),
    base.snapshot,
  );
}

/** Classifies a compound bash command; any refusal wins before prompts. */
async function _classifyBashCommand(
  command: string,
  workspace: Readonly<Workspace>,
): Promise<BashClassification> {
  const actions = parseShellActions(command);
  const operations: ConfirmableOperation[] = [];
  const snapshots: ResolvedTargetSnapshot[] = [];
  let firstRefusal: string | undefined;

  await actions.reduce<Promise<void>>(async (previous, action) => {
    await previous;
    if (firstRefusal !== undefined) {
      return;
    }
    const result = await _classifyShellAction(action, workspace);
    if (result.decision === "refuse") {
      firstRefusal = result.reason;
      return;
    }
    snapshots.push(...result.snapshots);
    if (result.decision === "confirm") {
      operations.push(...result.operations);
    }
  }, Promise.resolve());

  if (firstRefusal !== undefined) {
    return { decision: "refuse", reason: firstRefusal };
  }
  return operations.length === 0
    ? { decision: "allow", snapshots }
    : { decision: "confirm", operations, snapshots };
}

/** Verifies two ordered target snapshot lists remain identical. */
function _snapshotsUnchanged(
  before: readonly ResolvedTargetSnapshot[],
  after: readonly ResolvedTargetSnapshot[],
): boolean {
  if (before.length !== after.length) {
    return false;
  }
  return before.every((snapshot, snapshotIndex) => {
    const nextSnapshot = after[snapshotIndex];
    return (
      nextSnapshot !== undefined &&
      isTargetSnapshotUnchanged(snapshot, nextSnapshot)
    );
  });
}

/** Verifies two ordered operation lists still refer to identical targets. */
function _operationsUnchanged(
  before: readonly ConfirmableOperation[],
  after: readonly ConfirmableOperation[],
): boolean {
  if (before.length !== after.length) {
    return false;
  }
  return before.every((prevOperation, operationIndex) => {
    const nextOperation = after[operationIndex];
    return (
      nextOperation !== undefined &&
      prevOperation.action === nextOperation.action &&
      prevOperation.targetDisplay === nextOperation.targetDisplay &&
      _snapshotsUnchanged(prevOperation.snapshots, nextOperation.snapshots)
    );
  });
}

/** Checks that a re-classified bash command matches its prior authorization. */
function _bashClassificationUnchanged(
  before: Readonly<AllowedOrConfirmBash>,
  after: Readonly<AllowedOrConfirmBash>,
): boolean {
  if (
    before.decision !== after.decision ||
    !_snapshotsUnchanged(before.snapshots, after.snapshots)
  ) {
    return false;
  }
  if (before.decision === "confirm" && after.decision === "confirm") {
    return _operationsUnchanged(before.operations, after.operations);
  }
  return true;
}

type RevalidateBashCommandOptions = {
  command: string;
  workspace: Readonly<Workspace>;
  expected: Readonly<AllowedOrConfirmBash>;
  changedReason: string;
};

/** Rechecks a bash command against its authorized targets without prompting. */
async function _revalidateBashCommand(
  options: Readonly<RevalidateBashCommandOptions>,
): Promise<RevalidationResult> {
  try {
    const rechecked = await _classifyBashCommand(
      options.command,
      options.workspace,
    );
    if (rechecked.decision === "refuse") {
      return { ok: false, reason: rechecked.reason };
    }
    if (!_bashClassificationUnchanged(options.expected, rechecked)) {
      return { ok: false, reason: options.changedReason };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: "Blocked: shell target revalidation failed unexpectedly.",
    };
  }
}

/** Prompts sequentially for each confirmable operation in order. */
async function _confirmOperationsSequentially(
  operations: readonly ConfirmableOperation[],
  auth: Readonly<AuthorizeOptions>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return operations.reduce<
    Promise<{ ok: true } | { ok: false; reason: string }>
  >(
    async (previous, operation) => {
      const status = await previous;
      if (!status.ok) {
        return status;
      }
      const confirmed = await requestOperationConfirm({
        action: operation.action,
        target: operation.targetDisplay,
        ctx: auth.ctx,
        remainingMs: auth.remainingMs,
        isCurrent: auth.isCurrent,
      });
      return confirmed.approved
        ? { ok: true }
        : { ok: false, reason: confirmed.reason };
    },
    Promise.resolve({ ok: true }),
  );
}

/** Builds a prompt-free revalidator for an authorized bash command. */
function _createBashRevalidator(
  command: string,
  workspace: Readonly<Workspace>,
  expected: Readonly<AllowedOrConfirmBash>,
): () => Promise<RevalidationResult> {
  return () => {
    return _revalidateBashCommand({
      command,
      workspace,
      expected,
      changedReason: "Blocked: shell target changed before execution.",
    });
  };
}

/** Authorizes a bash tool call: classify, confirm each, then revalidate. */
async function _authorizeBashTool(
  command: string,
  auth: Readonly<AuthorizeOptions>,
): Promise<Admission> {
  const first = await _classifyBashCommand(command, auth.workspace);
  if (first.decision === "refuse") {
    return { block: true, reason: first.reason };
  }
  if (first.decision === "allow") {
    return {
      block: false,
      revalidate: _createBashRevalidator(command, auth.workspace, first),
    };
  }
  const approval = await _confirmOperationsSequentially(first.operations, auth);
  if (!approval.ok) {
    return { block: true, reason: approval.reason };
  }
  const postConfirm = await _revalidateBashCommand({
    command,
    workspace: auth.workspace,
    expected: first,
    changedReason:
      "Blocked: shell target changed while waiting for confirmation.",
  });
  if (!postConfirm.ok) {
    return { block: true, reason: postConfirm.reason };
  }
  return {
    block: false,
    revalidate: _createBashRevalidator(command, auth.workspace, first),
  };
}

type RevalidateFileTargetOptions = {
  workspace: Readonly<Workspace>;
  rawPath: string;
  expectedDecision: "allow" | "confirm";
  expectedTarget: Readonly<ResolvedTargetSnapshot>;
  changedReason: string;
};

/** Rechecks a file target against its authorized snapshot without prompting. */
async function _revalidateFileTarget(
  options: Readonly<RevalidateFileTargetOptions>,
): Promise<RevalidationResult> {
  try {
    const rechecked = await classifyMutationTarget({
      workspace: options.workspace,
      rawPath: options.rawPath,
      mode: "pi-file",
      destructive: false,
    });
    if (rechecked.decision === "refuse") {
      return { ok: false, reason: rechecked.reason };
    }
    if (
      rechecked.decision !== options.expectedDecision ||
      !isTargetSnapshotUnchanged(options.expectedTarget, rechecked.target)
    ) {
      return { ok: false, reason: options.changedReason };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: "Blocked: target revalidation failed unexpectedly.",
    };
  }
}

type ConfirmAndRevalidateFileOptions = {
  toolName: "write" | "edit";
  rawPath: string;
  workspace: Readonly<Workspace>;
  auth: Readonly<AuthorizeOptions>;
  confirmedTarget: Readonly<ResolvedTargetSnapshot>;
};

/** Requests confirmation for an external file mutation, then revalidates it. */
async function _confirmAndRevalidateFileTool(
  options: Readonly<ConfirmAndRevalidateFileOptions>,
): Promise<Admission> {
  const { toolName, rawPath, workspace, auth, confirmedTarget } = options;
  const promptResult = await requestOperationConfirm({
    action: `${toolName} outside workspace`,
    target: confirmedTarget.canonicalPath,
    ctx: auth.ctx,
    remainingMs: auth.remainingMs,
    isCurrent: auth.isCurrent,
  });
  if (!promptResult.approved) {
    return { block: true, reason: promptResult.reason };
  }
  const postConfirm = await _revalidateFileTarget({
    workspace,
    rawPath,
    expectedDecision: "confirm",
    expectedTarget: confirmedTarget,
    changedReason: "Blocked: target changed while waiting for confirmation.",
  });
  if (!postConfirm.ok) {
    return { block: true, reason: postConfirm.reason };
  }
  return {
    block: false,
    target: {
      path: confirmedTarget.canonicalPath,
      exists: confirmedTarget.exists,
    },
    revalidate: () => {
      return _revalidateFileTarget({
        workspace,
        rawPath,
        expectedDecision: "confirm",
        expectedTarget: confirmedTarget,
        changedReason: "Blocked: target changed before execution.",
      });
    },
  };
}

type AuthorizeFileToolOptions = {
  toolName: "write" | "edit";
  rawPath: string;
  workspace: Readonly<Workspace>;
  auth: Readonly<AuthorizeOptions>;
};

/** Authorizes a `write` or `edit` call with confirmation and revalidation. */
async function _authorizeFileTool(
  options: Readonly<AuthorizeFileToolOptions>,
): Promise<Admission> {
  const { toolName, rawPath, workspace, auth } = options;
  const first = await classifyMutationTarget({
    workspace,
    rawPath,
    mode: "pi-file",
    destructive: false,
  });
  if (first.decision === "refuse") {
    return { block: true, reason: first.reason };
  }
  if (first.decision === "allow") {
    return {
      block: false,
      target: {
        path: first.target.canonicalPath,
        exists: first.target.exists,
      },
      revalidate: () => {
        return _revalidateFileTarget({
          workspace,
          rawPath,
          expectedDecision: "allow",
          expectedTarget: first.target,
          changedReason: "Blocked: target changed before execution.",
        });
      },
    };
  }
  return _confirmAndRevalidateFileTool({
    toolName,
    rawPath,
    workspace,
    auth,
    confirmedTarget: first.target,
  });
}

/**
 * Authorizes model-issued `write`, `edit`, and `bash` tool calls before
 * execution, refusing protected or ambiguous targets, requiring fresh
 * per-operation consent for risky actions, and revalidating targets after
 * waits.
 */
export async function authorize(
  options: Readonly<AuthorizeOptions>,
): Promise<Admission> {
  try {
    const toolName = options.event.toolName;
    if (toolName !== "write" && toolName !== "edit" && toolName !== "bash") {
      return { block: false };
    }
    const liveness = checkGuardLiveness(options);
    if (!liveness.ok) {
      return { block: true, reason: liveness.reason };
    }
    if (toolName === "write" || toolName === "edit") {
      const parsed = _FILE_TOOL_INPUT_SCHEMA.safeParse(options.event.input);
      return parsed.success
        ? await _authorizeFileTool({
            toolName,
            rawPath: parsed.data.path,
            workspace: options.workspace,
            auth: options,
          })
        : {
            block: true,
            reason: `Blocked ${toolName}: invalid file path input.`,
          };
    }
    const parsedBash = _BASH_TOOL_INPUT_SCHEMA.safeParse(options.event.input);
    return parsedBash.success
      ? await _authorizeBashTool(parsedBash.data.command, options)
      : { block: true, reason: "Blocked bash: invalid command input." };
  } catch {
    return {
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    };
  }
}
