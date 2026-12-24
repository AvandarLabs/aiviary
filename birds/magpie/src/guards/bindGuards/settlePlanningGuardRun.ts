import type {
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../../planning/readPolicy/readPolicyStatusHelpers.ts";
import { assertWorkspaceCwdIntact } from "../checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import type { PlanningGuardRuntime, Run } from "./bindGuards.types.ts";
import {
  readContextCwd,
  readContextMode,
} from "./createRun/runTimerHelpers.ts";
import {
  isRunReportable,
  stopIfWallExpired,
} from "./evidenceEligibilityHelpers.ts";
import {
  hasPendingContextMessages,
  isContextAborted,
  type GuardController,
} from "./guardContextHelpers.ts";

/** Options for settling a planning guard-only run at `agent_settled`. */
export type SettlePlanningGuardOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  planning: PlanningGuardRuntime;
  reportStoppedRun: () => Promise<void>;
};

type VerifyPlanningSettlementCwdOptions = {
  controller: GuardController;
  ctx: ExtensionContext;
  expectedCwd: string;
  planning: PlanningGuardRuntime;
};

/** Checks synchronous runtime and guard conditions for clean settlement. */
function _isPlanningSettlementCleanSync(
  options: Readonly<SettlePlanningGuardOptions>,
): boolean {
  const { controller, run, event, ctx: context, mode, planning } = options;
  return (
    event.aborted === false &&
    run.evidence.completion.lastAssistantStopReason === "stop" &&
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    controller.options.session.isReady() &&
    !controller.options.session.isBlocked() &&
    controller.options.session.getFailure() === undefined &&
    controller.activeRun === run &&
    !run.isDisposed() &&
    run.getStopReason() === undefined &&
    !run.getEvidenceSignal().aborted &&
    !isContextAborted(context) &&
    !isContextAborted(run.getContext()) &&
    !hasPendingContextMessages(context) &&
    run.remainingMs() > 0 &&
    mode === "rpc" &&
    readContextMode(context) === "rpc" &&
    planning.isReady() &&
    planning.getWorkspace() !== undefined &&
    planning.getRunPromptOrdinal(run) !== undefined
  );
}

/** Verifies live `ctx.cwd` and workspace root still match pinned cwd. */
async function _verifyPlanningSettlementCwd(
  options: Readonly<VerifyPlanningSettlementCwdOptions>,
): Promise<boolean> {
  const { controller, ctx: context, expectedCwd, planning } = options;
  const workspace = planning.getWorkspace();
  const rawCwd = readContextCwd(context);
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
  const { run, ctx: context, planning, expectedWorkspaceCwd } = options;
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
    context.ui.setStatus(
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
export async function settlePlanningGuardRun(
  options: Readonly<SettlePlanningGuardOptions>,
): Promise<void> {
  const {
    controller,
    run,
    event,
    ctx: context,
    planning,
    reportStoppedRun,
  } = options;
  if (event.aborted !== false) {
    run.abortEvidence();
  }
  await run.waitForInFlight();
  const workspace = planning.getWorkspace();
  const isCwdValid =
    workspace !== undefined && _isPlanningSettlementCleanSync(options)
      ? await _verifyPlanningSettlementCwd({
          controller,
          ctx: context,
          expectedCwd: workspace.cwd,
          planning,
        })
      : false;
  stopIfWallExpired({
    controller,
    run,
    eventAborted: event.aborted !== false,
    ctx: context,
  });
  run.clearTimer();
  const snapshot = run.freeze();
  if (snapshot.stopReason !== undefined) {
    if (isRunReportable({ controller, run })) {
      await reportStoppedRun();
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
