import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { invalidateCompletionForTurnStart } from "../evidence/completion/completionHelpers.ts";
import { createShell } from "../shell/createShell.ts";
import type { Run } from "./bindGuards.types.ts";
import { createRun } from "./createRun/createRun.ts";
import { abortContextSafely } from "./createRun/runTimerHelpers.ts";
import {
  findExhaustedBudget,
  isContextAborted,
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  type GuardController,
} from "./guardContextHelpers.ts";

/** Arms the wall-time deadline callback for one newly created run. */
function _armWallDeadlineForRun(
  options: Readonly<{ controller: GuardController; run: Run }>,
): void {
  const { controller, run } = options;
  run.armTimer({
    clock: controller.clock,
    onExpired: () => {
      if (
        !isSessionActiveAndUnblocked(controller) ||
        controller.activeRun !== run ||
        run.isSettled() ||
        run.getStopReason() !== undefined
      ) {
        return;
      }
      if (
        isContextAborted(run.getContext()) ||
        run.getEvidenceSignal().aborted
      ) {
        return;
      }
      run.stop("wall-time");
    },
  });
}

/** Aborts and invalidates one unfinished run, skipping frozen runs. */
export function abortUnfinishedRun(run: Run | undefined): void {
  if (run === undefined || run.isSettled()) {
    return;
  }
  run.abortEvidence();
  run.evidence.ledger?.invalidatePublication();
}

/** Updates an already-active non-settling run across retries/continuations. */
function _continueActiveRun(
  options: Readonly<{
    controller: GuardController;
    activeRun: Run;
    ctx: ExtensionContext;
  }>,
): void {
  const { controller, activeRun, ctx: context } = options;
  const { planning, build } = controller.toolContext;
  if (build?.isMeasurement(activeRun)) {
    // A measurement never prompts the model, so this prompt is not part of it.
    abortContextSafely(context);
    return;
  }
  activeRun.setContext(context);
  const pinnedMode = planning ?? build;
  if (pinnedMode !== undefined && !pinnedMode.isReady()) {
    abortContextSafely(context);
    return;
  }
  if (activeRun.getStopReason() === undefined && !isContextAborted(context)) {
    const exhausted = findExhaustedBudget({
      run: activeRun,
      checkTurnLimit: true,
    });
    if (exhausted !== undefined) {
      activeRun.stop(exhausted);
    }
  }
}

/** Prepares a planning or build child for `run`, or aborts it if not ready. */
function _beginPinnedModeRun(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ctx: ExtensionContext;
  }>,
): void {
  const { controller, run, ctx: context } = options;
  const { planning, build } = controller.toolContext;
  if (build !== undefined) {
    // Every step has its own checks, so a new run must load them again.
    controller.checksLoadPromise = undefined;
    controller.checksBinding = undefined;
  }
  const pinnedMode = planning ?? build;
  if (pinnedMode !== undefined && !pinnedMode.isReady()) {
    abortContextSafely(context);
    return;
  }
  planning?.registerRunPrompt(run);
}

/** Starts a new run if none exists, or keeps the active run across retries. */
export function onRunStartHook(
  options: Readonly<{ controller: GuardController; ctx: ExtensionContext }>,
): void {
  const { controller, ctx: context } = options;
  if (!isSessionActiveAndUnblocked(controller)) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx: context });
  const existing = controller.activeRun;
  if (
    existing !== undefined &&
    !existing.isSettled() &&
    !existing.isSettling()
  ) {
    _continueActiveRun({ controller, activeRun: existing, ctx: context });
    return;
  }
  if (existing?.isSettling()) {
    abortUnfinishedRun(existing);
  }
  controller.settlingRuns.forEach((settlingRun) => {
    abortUnfinishedRun(settlingRun);
  });
  const run = createRun({
    ctx: context,
    now: controller.options.now,
    wallClock: controller.wallClock,
    pi: controller.options.pi,
    createShellFn: controller.options.createShellFn ?? createShell,
  });
  controller.activeRun = run;
  _beginPinnedModeRun({ controller, run, ctx: context });
  _armWallDeadlineForRun({ controller, run });
}

/** Checks pre-turn budgets in priority order and counts permitted turns. */
export function onTurnStartHook(
  options: Readonly<{ controller: GuardController; ctx: ExtensionContext }>,
): void {
  const { controller, ctx: context } = options;
  const run = controller.activeRun;
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled() ||
    run.isSettling()
  ) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx: context });
  run.setContext(context);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
  invalidateCompletionForTurnStart(run.evidence.completion);
  if (run.getStopReason() !== undefined || isContextAborted(context)) {
    return;
  }
  const exhausted = findExhaustedBudget({ run, checkTurnLimit: true });
  if (exhausted !== undefined) {
    run.stop(exhausted);
    return;
  }
  run.recordTurnStart();
}
