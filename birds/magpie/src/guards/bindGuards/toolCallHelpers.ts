import type {
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  AdmittedFileTarget,
  RevalidationResult,
  Workspace,
} from "../safety/safety.types.ts";
import { buildTimeout } from "../shell/shell.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type EvaluateToolCallOptions,
  type ForwardToolResultOptions,
  type GuardToolCallOutcome,
  type GuardToolContext,
  type GuardToolResultOutcome,
  type Run,
  type StopReason,
} from "./bindGuards.types.ts";

type RunSafetyAuthOptions = {
  toolContext: Readonly<GuardToolContext>;
  run: Run;
  workspace: Readonly<Workspace>;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

type EnsureSharedCheckpointOptions = {
  toolContext: Readonly<GuardToolContext>;
  run: Run;
  workspace: Readonly<Workspace>;
  ctx: ExtensionContext;
};

type RevalidateTargetAfterCaptureOptions = {
  toolContext: Readonly<GuardToolContext>;
  run: Run;
  ctx: ExtensionContext;
  revalidate: (() => Promise<RevalidationResult>) | undefined;
};

type FinalizeAuthorizedMutationOptions = {
  toolContext: Readonly<GuardToolContext>;
  run: Run;
  workspace: Readonly<Workspace>;
  event: ToolCallEvent;
  ctx: ExtensionContext;
  revalidate: (() => Promise<RevalidationResult>) | undefined;
};

type AdmitMutatingToolOptions = {
  toolContext: Readonly<GuardToolContext>;
  run: Run;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

/** Maps a recorded `StopReason` to a concise `tool_call` block message. */
function _buildStopToolReason(stopReason: StopReason): string {
  if (stopReason === "wall-time") {
    return "Magpie stopped the run: wall-time budget exhausted (60m limit).";
  }
  if (stopReason === "turn-limit") {
    return "Magpie stopped the run: turn budget exhausted (100-turn limit).";
  }
  if (stopReason === "unchanged-turns") {
    return "Magpie stopped the run: unchanged tool-turn budget exhausted (20 unchanged turns).";
  }
  if (stopReason === "tool-repetition") {
    return "Magpie stopped the run: repeated tool call blocked 3 times without workspace progress.";
  }
  return "Magpie stopped the run: repeated assistant output detected.";
}

/** Safely reads whether `ctx.signal` is aborted on a live context. */
function _isSignalAborted(ctx: ExtensionContext): boolean {
  try {
    return ctx.signal?.aborted === true;
  } catch {
    return false;
  }
}

/** Returns true when `targetRun` is still the live, active, unstopped run. */
export function isRunCurrentlyLive(
  toolContext: Readonly<GuardToolContext>,
  targetRun: Readonly<Run>,
): boolean {
  return (
    !toolContext.isDisposed() &&
    toolContext.session.isCurrent() &&
    !toolContext.session.isBlocked() &&
    toolContext.session.getFailure() === undefined &&
    toolContext.getActiveRun() === targetRun &&
    !targetRun.isSettled() &&
    !targetRun.isDisposed() &&
    targetRun.getStopReason() === undefined
  );
}

/** Checks session ownership and M3 runtime block state before tools run. */
function _checkRuntimeBlock(
  toolContext: Readonly<GuardToolContext>,
): ToolCallEventResult | undefined {
  if (toolContext.isDisposed() || !toolContext.session.isCurrent()) {
    return {
      block: true,
      reason: "Magpie blocked tool execution on an inactive session.",
    };
  }
  if (
    toolContext.session.isBlocked() ||
    toolContext.session.getFailure() !== undefined
  ) {
    return {
      block: true,
      reason:
        toolContext.session.getFailure()?.message ??
        "Magpie blocked tool execution while runtime is unavailable.",
    };
  }
  return undefined;
}

/** Checks existing stop, cancellation, and budget limits before tools. */
function _checkRunBudgetsForTool(
  run: Run,
  ctx: ExtensionContext,
): ToolCallEventResult | undefined {
  const existingStop = run.getStopReason();
  if (existingStop !== undefined) {
    return {
      block: true,
      reason: _buildStopToolReason(existingStop),
      terminate: true,
    };
  }
  if (_isSignalAborted(ctx)) {
    return {
      block: true,
      reason: "Magpie blocked tool execution because the run was cancelled.",
    };
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: _buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  if (run.getTurns() > MAX_RUN_TURNS) {
    run.stop("turn-limit");
    return {
      block: true,
      reason: _buildStopToolReason("turn-limit"),
      terminate: true,
    };
  }
  if (run.getUnchangedTurns() >= MAX_UNCHANGED_TURNS) {
    run.stop("unchanged-turns");
    return {
      block: true,
      reason: _buildStopToolReason("unchanged-turns"),
      terminate: true,
    };
  }
  return undefined;
}

/** Evaluates the synchronous repetition window before timeout injection. */
function _checkSynchronousRepetition(
  run: Run,
  event: Readonly<ToolCallEvent>,
): ToolCallEventResult | undefined {
  let decision: "allow" | "block" | "stop";
  try {
    decision = run.repetition.attempt(event);
  } catch {
    return {
      block: true,
      reason: "Blocked tool call: invalid tool call payload.",
    };
  }
  if (decision === "allow") {
    return undefined;
  }
  run.incrementRepetitionBlocks();
  if (decision === "stop") {
    run.stop("tool-repetition");
    return {
      block: true,
      reason: _buildStopToolReason("tool-repetition"),
      terminate: true,
    };
  }
  return {
    block: true,
    reason: "Blocked repeated tool call: identical call repeated recently.",
  };
}

/** Rechecks ownership, cancellation, stop state, and time after an `await`. */
function _revalidateAfterWait(
  toolContext: Readonly<GuardToolContext>,
  run: Run,
  ctx: ExtensionContext,
): ToolCallEventResult | undefined {
  if (
    toolContext.isDisposed() ||
    !toolContext.session.isCurrent() ||
    toolContext.getActiveRun() !== run ||
    run.isSettled()
  ) {
    return { block: true, reason: "Blocked: session is no longer current." };
  }
  const runtimeBlock = _checkRuntimeBlock(toolContext);
  if (runtimeBlock !== undefined) {
    return runtimeBlock;
  }
  const existingStop = run.getStopReason();
  if (existingStop !== undefined) {
    return {
      block: true,
      reason: _buildStopToolReason(existingStop),
      terminate: true,
    };
  }
  if (_isSignalAborted(ctx)) {
    return { block: true, reason: "Blocked: run was cancelled." };
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: _buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  return undefined;
}

/** Resolves and revalidates workspace boundaries for a mutating tool call. */
async function _resolveMutatingWorkspace(
  toolContext: Readonly<GuardToolContext>,
  run: Run,
  ctx: ExtensionContext,
): Promise<
  | { ok: true; workspace: Workspace }
  | { ok: false; result: ToolCallEventResult }
> {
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
  const afterWait = _revalidateAfterWait(toolContext, run, ctx);
  if (afterWait !== undefined) {
    return { ok: false, result: afterWait };
  }
  if (!resolved.ok) {
    run.incrementSafetyBlocks();
    return { ok: false, result: { block: true, reason: resolved.reason } };
  }
  return { ok: true, workspace: resolved.workspace };
}

/** Runs Task 1 safety classification and confirmation, then revalidates. */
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
      return isRunCurrentlyLive(toolContext, run);
    },
  });
  const afterWait = _revalidateAfterWait(toolContext, run, ctx);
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
  const afterWait = _revalidateAfterWait(toolContext, run, ctx);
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
  let revalidation: RevalidationResult;
  try {
    revalidation = await revalidate();
  } catch {
    revalidation = {
      ok: false,
      reason: "Blocked: target revalidation failed unexpectedly.",
    };
  }
  const afterWait = _revalidateAfterWait(toolContext, run, ctx);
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
  run: Run,
  event: ToolCallEvent,
): ToolCallEventResult | undefined {
  if (event.toolName !== "bash") {
    return undefined;
  }
  const remainingMs = run.remainingMs();
  if (remainingMs <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: _buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  const mutableInput = event.input as Record<string, unknown>;
  const effectiveTimeout = buildTimeout({
    requested: mutableInput["timeout"],
    remainingMs,
  });
  if (effectiveTimeout === undefined) {
    return {
      block: true,
      reason:
        "Blocked bash: invalid timeout value; timeout must be a positive finite number.",
    };
  }
  mutableInput["timeout"] = effectiveTimeout;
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
  return _applyBashTimeoutOrBlock(run, event);
}

/** Evaluates safety, shared checkpoint, revalidation, timeout, and logging. */
async function _admitMutatingToolCall(
  options: Readonly<AdmitMutatingToolOptions>,
): Promise<GuardToolCallOutcome> {
  const { toolContext, run, event, ctx } = options;
  const workspaceResult = await _resolveMutatingWorkspace(
    toolContext,
    run,
    ctx,
  );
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

/**
 * Evaluates a model-issued `tool_call` in fixed gate order: runtime/budgets,
 * synchronous repetition, safety authorization, shared checkpoint capture,
 * post-capture target and liveness revalidation, bash timeout clamping, and
 * edit/write observation.
 */
export async function evaluateToolCall(
  options: Readonly<EvaluateToolCallOptions>,
): Promise<GuardToolCallOutcome> {
  const { toolContext, event, ctx } = options;
  const runtimeBlock = _checkRuntimeBlock(toolContext);
  if (runtimeBlock !== undefined) {
    return runtimeBlock;
  }
  const run = toolContext.getActiveRun();
  if (run === undefined) {
    return {
      block: true,
      reason: "Magpie blocked tool execution outside an active run.",
    };
  }
  run.setContext(ctx);
  const budgetBlock = _checkRunBudgetsForTool(run, ctx);
  if (budgetBlock !== undefined) {
    return budgetBlock;
  }
  const repetitionBlock = _checkSynchronousRepetition(run, event);
  if (repetitionBlock !== undefined) {
    return repetitionBlock;
  }
  const isMutatingTool =
    event.toolName === "write" ||
    event.toolName === "edit" ||
    event.toolName === "bash";
  if (!isMutatingTool) {
    return undefined;
  }
  return _admitMutatingToolCall({ toolContext, run, event, ctx });
}

/**
 * Forwards completed `tool_result` events to Task 3 read observations and
 * Task 4 shell spill retention, including work still finishing after abort.
 */
export async function forwardToolResult(
  options: Readonly<ForwardToolResultOptions>,
): Promise<GuardToolResultOutcome> {
  const { toolContext, event } = options;
  const run = toolContext.getActiveRun();
  if (
    toolContext.isDisposed() ||
    !toolContext.session.isCurrent() ||
    run === undefined ||
    run.isSettled()
  ) {
    return undefined;
  }
  if (event.toolName === "read") {
    await run.trackInFlight(run.observations.read(event));
    return undefined;
  }
  if (event.toolName !== "bash") {
    return undefined;
  }
  const workspace = run.getWorkspace();
  const checkpoint = run.getCheckpoint();
  if (workspace === undefined || checkpoint === undefined) {
    return undefined;
  }
  const shellResult = await run.trackInFlight(
    run.shell.finish({ event, workspace, directory: checkpoint.directory }),
  );
  if (
    toolContext.isDisposed() ||
    !toolContext.session.isCurrent() ||
    toolContext.getActiveRun() !== run
  ) {
    return undefined;
  }
  return shellResult;
}
