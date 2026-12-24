import { admitPlanningRead } from "../../../planning/readPolicy/admitPlanningRead.ts";
import type {
  EvaluateToolCallOptions,
  ForwardToolResultOptions,
  GuardToolCallOutcome,
  GuardToolResultOutcome,
} from "../bindGuards.types.ts";
import { admitMutatingToolCall } from "./mutatingToolAdmissionHelpers.ts";
import {
  checkRunBudgetsForTool,
  checkRuntimeBlock,
  checkSynchronousRepetition,
} from "./toolGateHelpers.ts";

/**
 * Evaluates a model-issued `tool_call` in fixed gate order: runtime/budgets,
 * synchronous repetition, safety authorization, shared checkpoint capture,
 * post-capture target and liveness revalidation, bash timeout clamping, and
 * edit/write observation.
 *
 * Called by `bindGuards` on every `tool_call` hook event.
 */
export async function evaluateToolCall(
  options: Readonly<EvaluateToolCallOptions>,
): Promise<GuardToolCallOutcome> {
  const { toolContext, event, ctx } = options;
  const runtimeBlock = checkRuntimeBlock(toolContext);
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
  const budgetBlock = checkRunBudgetsForTool({ run, ctx });
  if (budgetBlock !== undefined) {
    return budgetBlock;
  }
  const repetitionBlock = checkSynchronousRepetition({ run, event });
  if (repetitionBlock !== undefined) {
    return repetitionBlock;
  }
  if (toolContext.planning !== undefined) {
    return admitPlanningRead({ toolContext, event, ctx });
  }
  const isMutatingTool =
    event.toolName === "write" ||
    event.toolName === "edit" ||
    event.toolName === "bash";
  if (!isMutatingTool) {
    return undefined;
  }
  return admitMutatingToolCall({ toolContext, run, event, ctx });
}

/**
 * Forwards completed `tool_result` events to file-read observations and shell
 * spill retention, including work still finishing after abort.
 *
 * Called by `bindGuards` on every `tool_result` hook event.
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
  return toolContext.isDisposed() ||
    !toolContext.session.isCurrent() ||
    toolContext.getActiveRun() !== run
    ? undefined
    : shellResult;
}
