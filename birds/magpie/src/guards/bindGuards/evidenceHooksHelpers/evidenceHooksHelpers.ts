import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { onBeforeSettle } from "../../evidence/completion/completionHelpers.ts";
import type { Selection } from "../../evidence/declarations/declarationsHelpers.ts";
import type { Run, Verdict } from "../bindGuards.types.ts";
import {
  isRunOwned,
  isRunOwnedActive,
  stopIfWallExpired,
} from "../evidenceEligibilityHelpers.ts";
import {
  isCheckReportSuppressed,
  settleDeclaredChecksRun,
} from "../evidenceSettleHelpers/evidenceSettleHelpers.ts";
import {
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  type GuardController,
} from "../guardContextHelpers.ts";
import {
  recheckStartAfterBaseline,
  runStartupBaseline,
} from "./baselineRunHelpers.ts";
import {
  INVALID_CHECK_LOAD_FIX,
  ensureChecksLoaded,
  makeCheckSignalFromRun,
} from "./checksLoadingHelpers.ts";
import { abortRunForBaselineFailure } from "./baselineAbortHelpers.ts";
import { runCompletionCheckPass } from "./completionPassHelpers.ts";

export { ensureChecksLoaded } from "./checksLoadingHelpers.ts";

type SettleNonDeclaredOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  selection: Selection;
};

/** Returns true when `run` is ready to evaluate completion checks. */
function _isReadyForBeforeSettle(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  return (
    isSessionActiveAndUnblocked(controller) &&
    isRunOwnedActive({ controller, run }) &&
    run.evidence.selection?.kind === "declared" &&
    run.evidence.startupFailure === undefined &&
    run.evidence.baselineFailure === undefined &&
    run.evidence.cwdDriftFailure === undefined &&
    run.evidence.completion.baselineComplete
  );
}

/** Settles an omitted or invalid check selection after draining work. */
function _settleNonDeclaredSelection(
  options: Readonly<SettleNonDeclaredOptions>,
): Verdict | undefined {
  const { controller, run, event, selection } = options;
  if (selection.kind === "omitted") {
    stopIfWallExpired({ controller, run, eventAborted: event.aborted });
    const snapshot = run.freeze();
    return isCheckReportSuppressed({ controller, run, event, snapshot })
      ? { kind: "suppressed" }
      : { kind: "omitted" };
  }
  if (
    selection.kind !== "invalid" &&
    run.evidence.startupFailure?.isInvalidDeclaration !== true
  ) {
    return undefined;
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    return { kind: "suppressed" };
  }
  return {
    kind: "unverified",
    reason:
      run.evidence.startupFailure?.reason ??
      (selection.kind === "invalid"
        ? selection.reason
        : "Declared checks are invalid."),
    fix:
      run.evidence.startupFailure?.fix ??
      (selection.kind === "invalid" ? selection.fix : INVALID_CHECK_LOAD_FIX),
    isInvalidDeclaration: controller.toolContext.build === undefined,
    attempts: 0,
    repairs: 0,
    results: [],
    ledgerPath: undefined,
  };
}

/** Runs the main `settleChecks` flow after draining in-flight work. */
async function _settleLoadedRunChecks(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
  }>,
): Promise<Verdict> {
  const { controller, run, event } = options;
  if (!isRunOwned({ controller, run })) {
    return { kind: "suppressed" };
  }
  const isStepUnread =
    controller.toolContext.build !== undefined &&
    run.evidence.selection === undefined;
  if (isStepUnread) {
    // Settlement must not read, and so use up, a step that never began.
    return { kind: "suppressed" };
  }
  const binding =
    controller.checksBinding ?? (await ensureChecksLoaded(controller));
  if (!isRunOwned({ controller, run })) {
    return { kind: "suppressed" };
  }
  const selection = run.evidence.selection ?? binding.selection;
  const nonDeclared = _settleNonDeclaredSelection({
    controller,
    run,
    event,
    selection,
  });
  if (nonDeclared !== undefined) {
    return nonDeclared;
  }
  return selection.kind === "declared"
    ? settleDeclaredChecksRun({ controller, run, event, binding, selection })
    : { kind: "suppressed" };
}

/**
 * Awaits the launch check selection once on tracked `session_start`.
 *
 * Never throws through pi; failures retain an invalid selection state.
 */
export async function onSessionStartChecks(
  options: Readonly<{
    controller: GuardController;
    ctx?: ExtensionContext;
  }>,
): Promise<void> {
  const { controller, ctx } = options;
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx });
  try {
    await ensureChecksLoaded(controller);
  } catch {
    // Failures are already retained as invalid inside ensureChecksLoaded.
  }
}

/**
 * Validates launch checks and runs the memoized baseline once before work
 * on the active run's awaited `agent_start`.
 *
 * Called by `bindGuards` when `readChecks` or `build` is supplied, and by
 * `_measureStep` to measure a build step.
 */
export async function startChecks(controller: GuardController): Promise<void> {
  try {
    if (!isSessionActiveAndUnblocked(controller)) {
      return;
    }
    const run = controller.activeRun;
    if (run === undefined || !isRunOwnedActive({ controller, run })) {
      return;
    }
    const isInitialStart = run.evidence.baselinePromise === undefined;
    if (isInitialStart) {
      run.evidence.baselinePromise = run.trackInFlight(
        runStartupBaseline({ controller, run }),
      );
    }
    await run.evidence.baselinePromise;
    await run.trackInFlight(
      recheckStartAfterBaseline({ controller, run, isInitialStart }),
    );
  } catch {
    const activeRun = controller.activeRun;
    if (
      activeRun !== undefined &&
      isRunOwnedActive({ controller, run: activeRun })
    ) {
      abortRunForBaselineFailure({
        controller,
        run: activeRun,
        reason: "Baseline check initialization failed unexpectedly.",
        results: [],
      });
    }
  }
}

/**
 * Runs declared completion checks and bounded repair continuation at pi's
 * `agent_before_settle` boundary while keeping the run's ledger writable for
 * any follow-up or repair turn pi still schedules, catching unexpected errors
 * as unverified.
 */
export async function onBeforeSettleChecks(
  options: Readonly<{
    controller: GuardController;
    event: AgentBeforeSettleEvent;
    ctx: ExtensionContext;
  }>,
): Promise<AgentBeforeSettleEventResult | undefined> {
  const { controller, event, ctx } = options;
  rememberControllerSessionManager({ controller, ctx });
  const run = controller.activeRun;
  if (run === undefined || !_isReadyForBeforeSettle({ controller, run })) {
    return undefined;
  }
  try {
    return await onBeforeSettle({
      event,
      ctx,
      run,
      state: run.evidence.completion,
      isCurrent: () => {
        return isRunOwnedActive({ controller, run });
      },
      isHealthy: () => {
        return isSessionActiveAndUnblocked(controller);
      },
      signal: makeCheckSignalFromRun({ controller, run, ctx }),
      check: (attempt) => {
        return runCompletionCheckPass({ controller, run, ctx, attempt });
      },
    });
  } catch {
    run.evidence.ledger?.invalidatePublication();
    run.evidence.completion.candidate = undefined;
    run.evidence.completion.terminalFailure = {
      kind: "incomplete",
      attempt: run.evidence.completion.attempts,
      failureKind: "execution-error",
      reason: "Completion check boundary failed unexpectedly.",
      results: [],
    };
    return undefined;
  }
}

/**
 * Drains in-flight work, keeps ownership and the wall-time timer live through
 * final verification, persistence, and post-persistence freshness gating,
 * freezes guards only after terminal publication, closes the ledger once, and
 * returns the run `Verdict`.
 *
 * Called by `settlementHelpers` on `agent_settled` when checks are bound.
 */
export async function settleChecks(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
  }>,
): Promise<Verdict> {
  const { controller, run, event } = options;
  try {
    if (event.aborted) {
      run.abortEvidence();
    }
    await run.waitForInFlight();
    return await _settleLoadedRunChecks({ controller, run, event });
  } catch {
    run.evidence.ledger?.invalidatePublication();
    stopIfWallExpired({ controller, run, eventAborted: event.aborted });
    const snapshot = run.freeze();
    return isCheckReportSuppressed({ controller, run, event, snapshot })
      ? { kind: "suppressed" }
      : {
          kind: "unverified",
          reason: "Check settlement failed unexpectedly.",
          isInvalidDeclaration: false,
          attempts: run.evidence.completion.attempts,
          repairs: run.evidence.completion.repairs,
          results: [],
          ledgerPath: run.evidence.ledger?.path,
        };
  } finally {
    await run.closeLedgerOnce();
  }
}
