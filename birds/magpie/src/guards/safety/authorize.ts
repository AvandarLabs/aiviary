import { z } from "zod";
import { authorizeBashTool } from "./authorizeHelpers/bashAuthorizeHelpers.ts";
import type {
  Admission,
  AuthorizeOptions,
  ResolvedTargetSnapshot,
  RevalidationResult,
  Workspace,
} from "./safety.types.ts";
import {
  checkGuardLiveness,
  requestOperationConfirm,
} from "./safetyConfirmHelpers.ts";
import {
  classifyMutationTarget,
  isTargetSnapshotUnchanged,
} from "./workspacePathHelpers/workspacePathHelpers.ts";

const _FILE_TOOL_INPUT_SCHEMA = z.looseObject({
  path: z.string(),
});

const _BASH_TOOL_INPUT_SCHEMA = z.looseObject({
  command: z.string(),
});

type RevalidateFileTargetOptions = {
  workspace: Workspace;
  rawPath: string;
  expectedDecision: "allow" | "confirm";
  expectedTarget: ResolvedTargetSnapshot;
  changedReason: string;
  gitEnv: Record<string, string> | undefined;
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
      gitEnv: options.gitEnv,
    });
    if (rechecked.decision === "refuse") {
      return { ok: false, reason: rechecked.reason };
    }
    if (
      rechecked.decision !== options.expectedDecision ||
      !isTargetSnapshotUnchanged({
        before: options.expectedTarget,
        after: rechecked.target,
      })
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
  workspace: Workspace;
  auth: AuthorizeOptions;
  confirmedTarget: ResolvedTargetSnapshot;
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
    gitEnv: auth.gitEnv,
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
        gitEnv: auth.gitEnv,
      });
    },
  };
}

type AuthorizeFileToolOptions = {
  toolName: "write" | "edit";
  rawPath: string;
  workspace: Workspace;
  auth: AuthorizeOptions;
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
    gitEnv: auth.gitEnv,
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
          gitEnv: auth.gitEnv,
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
 *
 * Called by `bindGuards` before admitting mutating tool calls.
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
      ? await authorizeBashTool({
          command: parsedBash.data.command,
          auth: options,
        })
      : { block: true, reason: "Blocked bash: invalid command input." };
  } catch {
    return {
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    };
  }
}
