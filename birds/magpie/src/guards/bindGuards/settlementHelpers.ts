import type {
  AgentSettledEvent,
  ExtensionContext,
  ToolExecutionUpdateEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../../planning/readPolicy.ts";
import { assertWorkspaceCwdIntact } from "../checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { recordAssistantStopReason } from "../evidence/completion/completionHelpers.ts";
import type { PlanningGuardRuntime, Run } from "./bindGuards.types.ts";
import {
  readContextCwd,
  readContextMode,
} from "./createRun/runTimerHelpers.ts";
import {
  isRunReportable,
  stopIfWallExpired,
} from "./evidenceEligibilityHelpers.ts";
import { settleChecks } from "./evidenceHooksHelpers/evidenceHooksHelpers.ts";
import {
  findExhaustedBudget,
  hasPendingContextMessages,
  isContextAborted,
  isSessionActiveAndUnblocked,
  notifyHandBackSafely,
  rememberControllerSessionManager,
  type GuardController,
} from "./guardContextHelpers.ts";
import { makeHandBackFromRun } from "./makeHandBackFromRun.ts";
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

type SettlePlanningGuardOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  planning: PlanningGuardRuntime;
};

/** Checks synchronous M3/M4 conditions for clean planning settlement. */
function _isPlanningSettlementCleanSync(
  options: Readonly<SettlePlanningGuardOptions>,
): boolean {
  const { controller, run, event, ctx, mode, planning } = options;
  const stopReason = run.evidence.completion.lastAssistantStopReason;
  const hasFailedStopReason =
    stopReason === "aborted" ||
    stopReason === "error" ||
    stopReason === "length";
  return (
    event.aborted === false &&
    !hasFailedStopReason &&
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    controller.options.session.isReady() &&
    !controller.options.session.isBlocked() &&
    controller.options.session.getFailure() === undefined &&
    controller.activeRun === run &&
    !run.isDisposed() &&
    run.getStopReason() === undefined &&
    !run.getEvidenceSignal().aborted &&
    !isContextAborted(ctx) &&
    !isContextAborted(run.getContext()) &&
    !hasPendingContextMessages(ctx) &&
    run.remainingMs() > 0 &&
    mode === "rpc" &&
    readContextMode(ctx) === "rpc" &&
    planning.isReady() &&
    planning.getWorkspace() !== undefined &&
    planning.getRunPromptOrdinal(run) !== undefined
  );
}

/** Verifies live `ctx.cwd` and workspace root still match pinned planning cwd. */
async function _verifyPlanningSettlementCwd(
  options: Readonly<{
    controller: GuardController;
    ctx: ExtensionContext;
    expectedCwd: string;
    planning: PlanningGuardRuntime;
  }>,
): Promise<boolean> {
  const { controller, ctx, expectedCwd, planning } = options;
  const workspace = planning.getWorkspace();
  const rawCwd = readContextCwd(ctx);
  if (
    workspace === undefined ||
    workspace.cwd !== expectedCwd ||
    rawCwd.trim() === "" ||
    rawCwd.includes("\0")
  ) {
    return false;
  }
  try {
    const liveCanonicalCwd = await controller.resolveRealCwdFn(rawCwd);
    if (liveCanonicalCwd !== expectedCwd) {
      return false;
    }
    await assertWorkspaceCwdIntact(workspace);
    return true;
  } catch {
    return false;
  }
}

/** Emits the single clean `settled` planning status if all gates pass. */
function _emitPlanningSettledStatusIfClean(
  options: Readonly<SettlePlanningGuardOptions> & {
    expectedWorkspaceCwd: string;
  },
): void {
  const { run, ctx, planning, expectedWorkspaceCwd } = options;
  const liveWorkspace = planning.getWorkspace();
  if (
    liveWorkspace === undefined ||
    liveWorkspace.cwd !== expectedWorkspaceCwd ||
    !_isPlanningSettlementCleanSync(options)
  ) {
    return;
  }
  const promptOrdinal = planning.claimSettlementEmission(run);
  if (promptOrdinal === undefined) {
    return;
  }
  try {
    ctx.ui.setStatus(
      MAGPIE_PLAN_STATUS_KEY,
      formatPlanningStatusText({
        version: 1,
        phase: "settled",
        runId: planning.runId,
        correlation: planning.correlation,
        cwd: liveWorkspace.cwd,
        promptOrdinal,
      }),
    );
  } catch {
    // Ignore status errors on invalidated RPC contexts during teardown.
  }
}

/** Settles a planning guard-only run and emits at most one clean status. */
async function _settlePlanningGuardRun(
  options: Readonly<SettlePlanningGuardOptions>,
): Promise<void> {
  const { controller, run, event, ctx, mode, planning } = options;
  if (event.aborted !== false) {
    run.abortEvidence();
  }
  await run.waitForInFlight();
  const workspace = planning.getWorkspace();
  const isCwdValid =
    workspace !== undefined && _isPlanningSettlementCleanSync(options)
      ? await _verifyPlanningSettlementCwd({
          controller,
          ctx,
          expectedCwd: workspace.cwd,
          planning,
        })
      : false;
  stopIfWallExpired({
    controller,
    run,
    eventAborted: event.aborted !== false,
    ctx,
  });
  run.clearTimer();
  const snapshot = run.freeze();
  if (snapshot.stopReason !== undefined) {
    if (isRunReportable({ controller, run })) {
      await _reportSettledGuardStop({ controller, run, ctx, mode });
    }
    return;
  }
  if (isCwdValid && workspace !== undefined) {
    _emitPlanningSettledStatusIfClean({
      ...options,
      expectedWorkspaceCwd: workspace.cwd,
    });
  }
}

/** Settles a run when evidence checks are not bound. */
async function _settleGuardOnlyRun(
  options: Readonly<SettleWithEvidenceGateOptions>,
): Promise<void> {
  const { controller, run, event, ctx, mode } = options;
  const planning = controller.toolContext.planning;
  if (planning !== undefined) {
    await _settlePlanningGuardRun({
      controller,
      run,
      event,
      ctx,
      mode,
      planning,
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
  await _reportSettledGuardStop({ controller, run, ctx, mode });
}

/** Settles a run when evidence checks are bound via `readChecks`. */
async function _settleWithEvidenceGate(
  options: Readonly<SettleWithEvidenceGateOptions>,
): Promise<void> {
  const { controller, run, event, ctx, mode } = options;
  const verdict = await settleChecks({ controller, run, event });
  const snapshot = run.freeze();
  if (!isRunReportable({ controller, run })) {
    return;
  }
  if (snapshot.stopReason !== undefined) {
    await _reportSettledGuardStop({ controller, run, ctx, mode });
    return;
  }
  reportChecks({ ctx, mode, verdict, controller });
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
  try {
    if (controller.options.readChecks === undefined) {
      await _settleGuardOnlyRun({ controller, run, event, ctx, mode });
      return;
    }
    await _settleWithEvidenceGate({ controller, run, event, ctx, mode });
  } finally {
    controller.settlingRuns.delete(run);
    if (controller.activeRun === run) {
      controller.activeRun = undefined;
    }
    await run.closeLedgerOnce();
    run.dispose();
  }
}
