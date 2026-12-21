import {
  isToolCallEventType,
  type ExtensionContext,
  type ToolCallEvent,
  type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  AdmittedFileTarget,
  RevalidationResult,
  Workspace,
} from "../../safety/safety.types.ts";
import { makeTimeoutSecondsFromBudget } from "../../shell/makeTimeoutSecondsFromBudget/makeTimeoutSecondsFromBudget.ts";
import type {
  GuardToolCallOutcome,
  GuardToolContext,
  Run,
} from "../bindGuards.types.ts";
import {
  buildStopToolReason,
  isRunCurrentlyLive,
  revalidateAfterWait,
} from "./toolGateHelpers.ts";

type RunSafetyAuthOptions = {
  toolContext: GuardToolContext;
  run: Run;
  workspace: Workspace;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

type EnsureSharedCheckpointOptions = {
  toolContext: GuardToolContext;
  run: Run;
  workspace: Workspace;
  ctx: ExtensionContext;
};

type RevalidateTargetAfterCaptureOptions = {
  toolContext: GuardToolContext;
  run: Run;
  ctx: ExtensionContext;
  revalidate: (() => Promise<RevalidationResult>) | undefined;
};

type FinalizeAuthorizedMutationOptions = {
  toolContext: GuardToolContext;
  run: Run;
  workspace: Workspace;
  event: ToolCallEvent;
  ctx: ExtensionContext;
  revalidate: (() => Promise<RevalidationResult>) | undefined;
};

/** Options for admitting a mutating `write`, `edit`, or `bash` tool call. */
export type AdmitMutatingToolOptions = {
  toolContext: GuardToolContext;
  run: Run;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

/** Verifies and revalidates workspace boundaries for a mutating tool call. */
async function _getMutatingWorkspace(
  options: Readonly<{
    toolContext: GuardToolContext;
    run: Run;
    ctx: ExtensionContext;
  }>,
): Promise<
  | { ok: true; workspace: Workspace }
  | { ok: false; result: ToolCallEventResult }
> {
  const { toolContext, run, ctx } = options;
  if (toolContext.packageDir === undefined || toolContext.packageDir === "") {
    run.incrementSafetyBlocks();
    return {
      ok: false,
      result: {
        block: true,
        reason: "Blocked: Magpie isolated launch layout is unavailable.",
      },
    };
  }
  const resolved = await run.ensureWorkspace({
    packageDir: toolContext.packageDir,
    createWorkspaceFn: toolContext.createWorkspaceFn,
  });
  const afterWait = revalidateAfterWait({ toolContext, run, ctx });
  if (afterWait !== undefined) {
    return { ok: false, result: afterWait };
  }
  if (!resolved.ok) {
    run.incrementSafetyBlocks();
    return { ok: false, result: { block: true, reason: resolved.reason } };
  }
  return { ok: true, workspace: resolved.workspace };
}

/** Runs safety classification and confirmation, then revalidates state. */
async function _runSafetyAuthorization(
  options: Readonly<RunSafetyAuthOptions>,
): Promise<
  | {
      ok: true;
      target?: AdmittedFileTarget;
      revalidate?: () => Promise<RevalidationResult>;
    }
  | { ok: false; result: ToolCallEventResult }
> {
  const { toolContext, run, workspace, event, ctx } = options;
  const admission = await toolContext.authorizeFn({
    workspace,
    event,
    ctx,
    remainingMs: () => {
      return run.remainingMs();
    },
    isCurrent: () => {
      return isRunCurrentlyLive({ toolContext, targetRun: run });
    },
  });
  const afterWait = revalidateAfterWait({ toolContext, run, ctx });
  if (afterWait !== undefined) {
    return { ok: false, result: afterWait };
  }
  if (admission.block) {
    run.incrementSafetyBlocks();
    return {
      ok: false,
      result: { block: true, reason: admission.reason },
    };
  }
  return {
    ok: true,
    target: admission.target,
    revalidate: admission.revalidate,
  };
}

/** Awaits shared lazily memoized checkpoint capture and revalidates state. */
async function _ensureSharedCheckpoint(
  options: Readonly<EnsureSharedCheckpointOptions>,
): Promise<ToolCallEventResult | undefined> {
  const { toolContext, run, workspace, ctx } = options;
  const captureOutcome = await run.ensureCheckpoint({
    workspace,
    captureFn: toolContext.captureFn,
  });
  const afterWait = revalidateAfterWait({ toolContext, run, ctx });
  if (afterWait !== undefined) {
    return afterWait;
  }
  if (!captureOutcome.ok) {
    run.incrementCheckpointBlocks();
    return { block: true, reason: captureOutcome.reason };
  }
  return undefined;
}

/** Rechecks authorized targets after capture, then ownership and wall time. */
async function _revalidateTargetAfterCapture(
  options: Readonly<RevalidateTargetAfterCaptureOptions>,
): Promise<ToolCallEventResult | undefined> {
  const { toolContext, run, ctx, revalidate } = options;
  if (revalidate === undefined) {
    return undefined;
  }
  const revalidation = await revalidate().catch((): RevalidationResult => {
    return {
      ok: false,
      reason: "Blocked: target revalidation failed unexpectedly.",
    };
  });
  const afterWait = revalidateAfterWait({ toolContext, run, ctx });
  if (afterWait !== undefined) {
    return afterWait;
  }
  if (!revalidation.ok) {
    run.incrementSafetyBlocks();
    return { block: true, reason: revalidation.reason };
  }
  return undefined;
}

/** Validates and applies bash `event.input.timeout` right before execution. */
function _applyBashTimeoutOrBlock(
  options: Readonly<{ run: Run; event: ToolCallEvent }>,
): ToolCallEventResult | undefined {
  const { run, event } = options;
  if (!isToolCallEventType("bash", event)) {
    return undefined;
  }
  const remainingMs = run.remainingMs();
  if (remainingMs <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  const effectiveTimeout = makeTimeoutSecondsFromBudget({
    requested: event.input.timeout,
    remainingMs,
  });
  if (effectiveTimeout === undefined) {
    return {
      block: true,
      reason:
        "Blocked bash: invalid timeout value; timeout must be a positive finite number.",
    };
  }
  event.input.timeout = effectiveTimeout;
  return undefined;
}

/** Runs shared checkpoint capture, post-capture target recheck, and timeout. */
async function _finalizeAuthorizedMutation(
  options: Readonly<FinalizeAuthorizedMutationOptions>,
): Promise<ToolCallEventResult | undefined> {
  const { toolContext, run, workspace, event, ctx, revalidate } = options;
  const checkpointBlock = await _ensureSharedCheckpoint({
    toolContext,
    run,
    workspace,
    ctx,
  });
  if (checkpointBlock !== undefined) {
    return checkpointBlock;
  }
  const targetBlock = await _revalidateTargetAfterCapture({
    toolContext,
    run,
    ctx,
    revalidate,
  });
  if (targetBlock !== undefined) {
    return targetBlock;
  }
  return _applyBashTimeoutOrBlock({ run, event });
}

/**
 * Evaluates safety authorization, shared checkpoint capture, post-capture
 * revalidation, bash timeout clamping, and edit/write observations.
 *
 * Called by `evaluateToolCall` for `write`, `edit`, and `bash` events.
 */
export async function admitMutatingToolCall(
  options: Readonly<AdmitMutatingToolOptions>,
): Promise<GuardToolCallOutcome> {
  const { toolContext, run, event, ctx } = options;
  const workspaceResult = await _getMutatingWorkspace({
    toolContext,
    run,
    ctx,
  });
  if (!workspaceResult.ok) {
    return workspaceResult.result;
  }
  const safetyResult = await _runSafetyAuthorization({
    toolContext,
    run,
    workspace: workspaceResult.workspace,
    event,
    ctx,
  });
  if (!safetyResult.ok) {
    return safetyResult.result;
  }
  const finalBlock = await _finalizeAuthorizedMutation({
    toolContext,
    run,
    workspace: workspaceResult.workspace,
    event,
    ctx,
    revalidate: safetyResult.revalidate,
  });
  if (finalBlock !== undefined) {
    return finalBlock;
  }
  if (event.toolName === "write" || event.toolName === "edit") {
    run.observations.admit({ event, target: safetyResult.target });
  }
  return undefined;
}
