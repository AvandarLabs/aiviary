import type {
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type GuardToolContext,
  type Run,
  type StopReason,
} from "../bindGuards.types.ts";

/** Maps a recorded `StopReason` to a concise `tool_call` block message. */
export function buildStopToolReason(stopReason: StopReason): string {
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
export function isSignalAborted(ctx: ExtensionContext): boolean {
  try {
    return ctx.signal?.aborted === true;
  } catch {
    return false;
  }
}

/**
 * Returns true when `targetRun` is still the live, active, unstopped run.
 *
 * Called by `mutatingToolAdmissionHelpers` when supplying liveness to
 * `authorize`.
 */
export function isRunCurrentlyLive(
  options: Readonly<{ toolContext: GuardToolContext; targetRun: Run }>,
): boolean {
  const { toolContext, targetRun } = options;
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

/** Checks session ownership and runtime block state before tools run. */
export function checkRuntimeBlock(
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
export function checkRunBudgetsForTool(
  options: Readonly<{ run: Run; ctx: ExtensionContext }>,
): ToolCallEventResult | undefined {
  const { run, ctx } = options;
  const existingStop = run.getStopReason();
  if (existingStop !== undefined) {
    return {
      block: true,
      reason: buildStopToolReason(existingStop),
      terminate: true,
    };
  }
  if (isSignalAborted(ctx)) {
    return {
      block: true,
      reason: "Magpie blocked tool execution because the run was cancelled.",
    };
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  if (run.getTurns() > MAX_RUN_TURNS) {
    run.stop("turn-limit");
    return {
      block: true,
      reason: buildStopToolReason("turn-limit"),
      terminate: true,
    };
  }
  if (run.getUnchangedTurns() >= MAX_UNCHANGED_TURNS) {
    run.stop("unchanged-turns");
    return {
      block: true,
      reason: buildStopToolReason("unchanged-turns"),
      terminate: true,
    };
  }
  return undefined;
}

/** Attempts synchronous repetition check without throwing on malformed input. */
function _attemptRepetition(
  options: Readonly<{ run: Run; event: ToolCallEvent }>,
): "allow" | "block" | "stop" | "invalid" {
  try {
    return options.run.repetition.attempt(options.event);
  } catch {
    return "invalid";
  }
}

/** Evaluates the synchronous repetition window before timeout injection. */
export function checkSynchronousRepetition(
  options: Readonly<{ run: Run; event: ToolCallEvent }>,
): ToolCallEventResult | undefined {
  const { run, event } = options;
  const decision = _attemptRepetition({ run, event });
  if (decision === "invalid") {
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
      reason: buildStopToolReason("tool-repetition"),
      terminate: true,
    };
  }
  return {
    block: true,
    reason: "Blocked repeated tool call: identical call repeated recently.",
  };
}

/** Rechecks ownership, cancellation, stop state, and time after an `await`. */
export function revalidateAfterWait(
  options: Readonly<{
    toolContext: GuardToolContext;
    run: Run;
    ctx: ExtensionContext;
  }>,
): ToolCallEventResult | undefined {
  const { toolContext, run, ctx } = options;
  if (
    toolContext.isDisposed() ||
    !toolContext.session.isCurrent() ||
    toolContext.getActiveRun() !== run ||
    run.isSettled()
  ) {
    return { block: true, reason: "Blocked: session is no longer current." };
  }
  const runtimeBlock = checkRuntimeBlock(toolContext);
  if (runtimeBlock !== undefined) {
    return runtimeBlock;
  }
  const existingStop = run.getStopReason();
  if (existingStop !== undefined) {
    return {
      block: true,
      reason: buildStopToolReason(existingStop),
      terminate: true,
    };
  }
  if (isSignalAborted(ctx)) {
    return { block: true, reason: "Blocked: run was cancelled." };
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return {
      block: true,
      reason: buildStopToolReason("wall-time"),
      terminate: true,
    };
  }
  return undefined;
}
