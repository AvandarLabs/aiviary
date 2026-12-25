import type {
  AgentSettledEvent,
  ExtensionContext,
  ToolExecutionUpdateEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { recordAssistantStopReason } from "../evidence/completion/completionHelpers.ts";
import type { Run } from "./bindGuards.types.ts";
import {
  createBuildStepResult,
  emitBuildStepSettled,
  saveBuildSeenPaths,
  type BuildStepResult,
} from "./buildHooksHelpers.ts";
import { isRunReportable } from "./evidenceEligibilityHelpers.ts";
import { settleChecks } from "./evidenceHooksHelpers/evidenceHooksHelpers.ts";
import {
  findExhaustedBudget,
  hasPendingContextMessages,
  isContextAborted,
  isEvidenceBound,
  isSessionActiveAndUnblocked,
  notifyHandBackSafely,
  rememberControllerSessionManager,
  type GuardController,
} from "./guardContextHelpers.ts";
import { makeHandBackFromRun } from "./makeHandBackFromRun.ts";
import { settlePlanningGuardRun } from "./settlePlanningGuardRun.ts";
import { reportChecks } from "./reportChecks.ts";

/** Reads `stopReason` safely from an assistant turn-end message object. */
function _readMessageStopReason(message: unknown): unknown {
  if (typeof message !== "object" || message === null) {
    return undefined;
  }
  if ("role" in message && message.role !== "assistant") {
    return undefined;
  }
  return "stopReason" in message ? message.stopReason : undefined;
}

/** Observes workspace progress after a tool-bearing turn if still active. */
async function _observeToolBearingTurn(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<boolean> {
  const { controller, run } = options;
  const checkpoint = run.getCheckpoint();
  if (checkpoint === undefined) {
    run.recordToolTurnProgress("pre-capture");
    return true;
  }
  const observation = await run.trackInFlight(checkpoint.observe());
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.activeRun !== run ||
    run.isSettled()
  ) {
    return false;
  }
  run.recordToolTurnProgress(observation);
  return true;
}

type CheckPostTurnBudgetsOptions = {
  controller: GuardController;
  run: Run;
  event: TurnEndEvent;
  ctx: ExtensionContext;
  isToolBearingTurn: boolean;
};

/** Evaluates post-turn budgets when another turn or continuation is due. */
function _checkPostTurnBudgets(
  options: Readonly<CheckPostTurnBudgetsOptions>,
): void {
  const { controller, run, event, ctx, isToolBearingTurn } = options;
  const isCancelled =
    isContextAborted(ctx) ||
    _readMessageStopReason(event.message) === "aborted";
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run.getStopReason() !== undefined ||
    isCancelled
  ) {
    return;
  }
  const willContinue =
    isToolBearingTurn ||
    event.continue === true ||
    hasPendingContextMessages(ctx);
  if (!willContinue) {
    return;
  }
  const exhausted = findExhaustedBudget({ run, checkTurnLimit: true });
  if (exhausted !== undefined) {
    run.stop(exhausted);
  }
}

/**
 * Observes post-batch workspace changes and checks post-batch budgets.
 *
 * Called by `bindGuards` on `turn_end`.
 */
export async function onTurnEndHook(
  options: Readonly<{
    controller: GuardController;
    event: TurnEndEvent;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { controller, event, ctx } = options;
  const run = controller.activeRun;
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    run === undefined ||
    run.isSettled() ||
    run.isSettling()
  ) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx });
  run.setContext(ctx);
  recordAssistantStopReason({
    state: run.evidence.completion,
    stopReason: _readMessageStopReason(event.message),
  });
  const isToolBearingTurn =
    Array.isArray(event.toolResults) && event.toolResults.length > 0;
  if (isToolBearingTurn) {
    const remainedCurrent = await _observeToolBearingTurn({ controller, run });
    if (!remainedCurrent) {
      return;
    }
  }
  _checkPostTurnBudgets({
    controller,
    run,
    event,
    ctx,
    isToolBearingTurn,
  });
}

/**
 * Forwards live bash execution updates, including after guard aborts.
 *
 * Called by `bindGuards` on `tool_execution_update`.
 */
export function onToolExecutionUpdateHook(
  options: Readonly<{
    controller: GuardController;
    event: ToolExecutionUpdateEvent;
  }>,
): void {
  const { controller, event } = options;
  const run = controller.activeRun;
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  run.shell.update(event);
}

type SettledRunContextOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
};

type SettleWithEvidenceGateOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
};

/** Reports one sanitized hand-back for a stopped run if still current. */
async function _reportSettledGuardStop(
  options: Readonly<SettledRunContextOptions>,
): Promise<void> {
  const { controller, run, ctx, mode } = options;
  const report = await run.trackInFlight(makeHandBackFromRun(run));
  if (!isRunReportable({ controller, run })) {
    return;
  }
  controller.reportError({
    command: "magpie",
    message: report.message,
    fix: report.fix,
  });
  notifyHandBackSafely({
    ctx,
    mode,
    text: `${report.message} ${report.fix}`,
  });
  if (mode === "print" || mode === "json") {
    controller.options.onOneShotFailure?.();
  }
}

/** Settles a run when evidence checks are not bound. */
async function _settleGuardOnlyRun(
  options: Readonly<SettleWithEvidenceGateOptions>,
): Promise<void> {
  const { controller, run, event, ctx: context, mode } = options;
  const planning = controller.toolContext.planning;
  if (planning !== undefined) {
    await settlePlanningGuardRun({
      controller,
      run,
      event,
      ctx: context,
      mode,
      planning,
      reportStoppedRun: () => {
        return _reportSettledGuardStop({ controller, run, ctx: context, mode });
      },
    });
    return;
  }
  run.clearTimer();
  await run.waitForInFlight();
  const snapshot = run.freeze();
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.options.session.getFailure() !== undefined ||
    snapshot.stopReason === undefined
  ) {
    return;
  }
  await _reportSettledGuardStop({ controller, run, ctx: context, mode });
}

/**
 * Settles a run when evidence checks are bound, and reports its verdict.
 *
 * Returns how the step ended in build mode, and `undefined` otherwise.
 */
async function _settleWithEvidenceGate(
  options: Readonly<SettleWithEvidenceGateOptions>,
): Promise<BuildStepResult | undefined> {
  const { controller, run, event, ctx, mode } = options;
  const verdict = await settleChecks({ controller, run, event });
  const snapshot = run.freeze();
  const stepResult = createBuildStepResult({
    controller,
    run,
    event,
    verdict,
    snapshot,
  });
  if (!isRunReportable({ controller, run })) {
    return stepResult;
  }
  if (snapshot.stopReason !== undefined) {
    await _reportSettledGuardStop({ controller, run, ctx, mode });
    return stepResult;
  }
  if (stepResult?.outcome !== "measured") {
    reportChecks({ ctx, mode, verdict, controller });
  }
  return stepResult;
}

/**
 * Settles a run idempotently, keeping run ownership and the wall-time timer
 * active through final check verification before freezing guards and reporting.
 *
 * Called by `bindGuards` on `agent_settled`.
 */
export async function onAgentSettledHook(
  options: Readonly<{
    controller: GuardController;
    event: AgentSettledEvent;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { controller, event, ctx } = options;
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  const run = controller.activeRun;
  if (run === undefined || !run.beginSettling()) {
    return;
  }
  controller.settlingRuns.add(run);
  rememberControllerSessionManager({ controller, ctx });
  run.setContext(ctx);
  const mode = run.getMode();
  let stepResult: BuildStepResult | undefined;
  try {
    if (!isEvidenceBound(controller)) {
      await _settleGuardOnlyRun({ controller, run, event, ctx, mode });
      return;
    }
    stepResult = await _settleWithEvidenceGate({
      controller,
      run,
      event,
      ctx,
      mode,
    });
  } finally {
    controller.settlingRuns.delete(run);
    if (controller.activeRun === run) {
      controller.activeRun = undefined;
    }
    await run.closeLedgerOnce();
    await saveBuildSeenPaths({ controller, run });
    emitBuildStepSettled({ controller, run, ctx, result: stepResult });
    run.dispose();
  }
}
