import { parseShellActions } from "../parseShellActions/parseShellActions.ts";
import type {
  Admission,
  AuthorizeOptions,
  ResolvedTargetSnapshot,
  RevalidationResult,
  ShellAction,
  Workspace,
} from "../safety.types.ts";
import { requestOperationConfirm } from "../safetyConfirmHelpers.ts";
import { isTargetSnapshotUnchanged } from "../workspacePathHelpers/workspacePathHelpers.ts";
import {
  buildActionBaseDir,
  classifySingleTargetAction,
  classifyTransferDestAction,
  type AllowedOrConfirmBash,
  type BashClassification,
  type ConfirmableOperation,
} from "./bashTargetClassifyHelpers.ts";
import { classifyGitAction } from "./gitActionClassifyHelpers.ts";

/** Prepends an optional working-directory snapshot to a bash classification. */
function _prependBaseSnapshot(
  options: Readonly<{
    classification: BashClassification;
    baseSnapshot: ResolvedTargetSnapshot | undefined;
  }>,
): BashClassification {
  const { classification, baseSnapshot } = options;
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
    action: ShellAction;
    baseDir: string;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<BashClassification> {
  const { action, baseDir, workspace, gitEnv } = options;
  if (action.kind === "copy-dest" || action.kind === "move-dest") {
    return classifyTransferDestAction({ action, baseDir, workspace, gitEnv });
  }
  if (action.target === undefined) {
    return { decision: "allow", snapshots: [] };
  }
  return classifySingleTargetAction({
    action,
    rawPath: action.target,
    baseDir,
    expandLeadingTilde: action.targetUnquotedTilde ?? false,
    workspace,
    forceExternalConfirm: false,
    gitEnv,
  });
}

/** Classifies a single `ShellAction` returned by `parseShellActions`. */
async function _classifyShellAction(
  options: Readonly<{
    action: ShellAction;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<BashClassification> {
  const { action, workspace, gitEnv } = options;
  if (action.kind === "unresolved" || action.kind === "build-refused") {
    return {
      decision: "refuse",
      reason: action.reason ?? `Blocked unresolved ${action.label}.`,
    };
  }
  const base = await buildActionBaseDir({ action, workspace });
  if (!base.ok) {
    return { decision: "refuse", reason: base.reason };
  }
  if (
    action.kind === "git-reset-hard" ||
    action.kind === "git-clean-force" ||
    action.kind === "git-force-push"
  ) {
    return classifyGitAction({
      action,
      baseDir: base.baseDir,
      baseSnapshot: base.snapshot,
      workspace,
      gitEnv,
    });
  }
  const classification = await _classifyNonGitShellAction({
    action,
    baseDir: base.baseDir,
    workspace,
    gitEnv,
  });
  return _prependBaseSnapshot({ classification, baseSnapshot: base.snapshot });
}

/** Classifies a compound bash command; any refusal wins before prompts. */
async function _classifyBashCommand(
  options: Readonly<{
    command: string;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
    policy: AuthorizeOptions["policy"];
  }>,
): Promise<BashClassification> {
  const actions = parseShellActions(options.command, {
    policy: options.policy,
  });
  const operations: ConfirmableOperation[] = [];
  const snapshots: ResolvedTargetSnapshot[] = [];
  for (const action of actions) {
    const result = await _classifyShellAction({
      action,
      workspace: options.workspace,
      gitEnv: options.gitEnv,
    });
    if (result.decision === "refuse") {
      return result;
    }
    snapshots.push(...result.snapshots);
    if (result.decision === "confirm") {
      operations.push(...result.operations);
    }
  }
  return operations.length === 0
    ? { decision: "allow", snapshots }
    : { decision: "confirm", operations, snapshots };
}

/** Verifies two ordered target snapshot lists remain identical. */
function _snapshotsUnchanged(
  options: Readonly<{
    before: readonly ResolvedTargetSnapshot[];
    after: readonly ResolvedTargetSnapshot[];
  }>,
): boolean {
  const { before, after } = options;
  if (before.length !== after.length) {
    return false;
  }
  return before.every((snapshot, snapshotIndex) => {
    const nextSnapshot = after[snapshotIndex];
    return (
      nextSnapshot !== undefined &&
      isTargetSnapshotUnchanged({ before: snapshot, after: nextSnapshot })
    );
  });
}

/** Verifies two ordered operation lists still refer to identical targets. */
function _operationsUnchanged(
  options: Readonly<{
    before: readonly ConfirmableOperation[];
    after: readonly ConfirmableOperation[];
  }>,
): boolean {
  const { before, after } = options;
  if (before.length !== after.length) {
    return false;
  }
  return before.every((prevOperation, operationIndex) => {
    const nextOperation = after[operationIndex];
    return (
      nextOperation !== undefined &&
      prevOperation.action === nextOperation.action &&
      prevOperation.targetDisplay === nextOperation.targetDisplay &&
      _snapshotsUnchanged({
        before: prevOperation.snapshots,
        after: nextOperation.snapshots,
      })
    );
  });
}

/** Checks that a re-classified bash command matches its prior authorization. */
function _bashClassificationUnchanged(
  options: Readonly<{
    before: AllowedOrConfirmBash;
    after: AllowedOrConfirmBash;
  }>,
): boolean {
  const { before, after } = options;
  if (
    before.decision !== after.decision ||
    !_snapshotsUnchanged({ before: before.snapshots, after: after.snapshots })
  ) {
    return false;
  }
  return before.decision === "confirm" && after.decision === "confirm"
    ? _operationsUnchanged({
        before: before.operations,
        after: after.operations,
      })
    : true;
}

type RevalidateBashCommandOptions = {
  command: string;
  workspace: Workspace;
  gitEnv: Record<string, string> | undefined;
  policy: AuthorizeOptions["policy"];
  expected: AllowedOrConfirmBash;
  changedReason: string;
};

/** Rechecks a bash command against its authorized targets without prompting. */
async function _revalidateBashCommand(
  options: Readonly<RevalidateBashCommandOptions>,
): Promise<RevalidationResult> {
  try {
    const rechecked = await _classifyBashCommand({
      command: options.command,
      workspace: options.workspace,
      gitEnv: options.gitEnv,
      policy: options.policy,
    });
    if (rechecked.decision === "refuse") {
      return { ok: false, reason: rechecked.reason };
    }
    if (
      !_bashClassificationUnchanged({
        before: options.expected,
        after: rechecked,
      })
    ) {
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
  options: Readonly<{
    operations: readonly ConfirmableOperation[];
    auth: AuthorizeOptions;
  }>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { operations, auth } = options;
  for (const operation of operations) {
    const confirmed = await requestOperationConfirm({
      action: operation.action,
      target: operation.targetDisplay,
      ctx: auth.ctx,
      remainingMs: auth.remainingMs,
      isCurrent: auth.isCurrent,
    });
    if (!confirmed.approved) {
      return { ok: false, reason: confirmed.reason };
    }
  }
  return { ok: true };
}

/** Builds a prompt-free revalidator for an authorized bash command. */
function _createBashRevalidator(
  options: Readonly<{
    command: string;
    workspace: Workspace;
    gitEnv: Record<string, string> | undefined;
    policy: AuthorizeOptions["policy"];
    expected: AllowedOrConfirmBash;
  }>,
): () => Promise<RevalidationResult> {
  return () => {
    return _revalidateBashCommand({
      command: options.command,
      workspace: options.workspace,
      gitEnv: options.gitEnv,
      policy: options.policy,
      expected: options.expected,
      changedReason: "Blocked: shell target changed before execution.",
    });
  };
}

/**
 * Authorizes a bash tool call: classify, confirm each operation, then
 * revalidate targets before admission.
 *
 * Called by `authorize` for `bash` tool calls.
 */
export async function authorizeBashTool(
  options: Readonly<{ command: string; auth: AuthorizeOptions }>,
): Promise<Admission> {
  const { command, auth } = options;
  const request = {
    command,
    workspace: auth.workspace,
    gitEnv: auth.gitEnv,
    policy: auth.policy,
  };
  const firstClassification = await _classifyBashCommand(request);
  if (firstClassification.decision === "refuse") {
    return { block: true, reason: firstClassification.reason };
  }
  if (firstClassification.decision === "allow") {
    return {
      block: false,
      revalidate: _createBashRevalidator({
        ...request,
        expected: firstClassification,
      }),
    };
  }
  const approval = await _confirmOperationsSequentially({
    operations: firstClassification.operations,
    auth,
  });
  if (!approval.ok) {
    return { block: true, reason: approval.reason };
  }
  const postConfirm = await _revalidateBashCommand({
    ...request,
    expected: firstClassification,
    changedReason:
      "Blocked: shell target changed while waiting for confirmation.",
  });
  if (!postConfirm.ok) {
    return { block: true, reason: postConfirm.reason };
  }
  return {
    block: false,
    revalidate: _createBashRevalidator({
      ...request,
      expected: firstClassification,
    }),
  };
}
