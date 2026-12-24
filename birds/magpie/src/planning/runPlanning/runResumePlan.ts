import { collectInteractiveAnswers } from "./collectInteractiveAnswers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { applyAnswers } from "../applyAnswers/applyAnswers.ts";
import type { PlanningResumeRequest } from "../args/args.types.ts";
import { revalidatePlan } from "../decision/decisionHelpers.ts";
import { buildNextCommandFromSavedPlan } from "../review/reviewHelpers.ts";
import type { SavedPlan } from "../store/store.types.ts";
import { readPlan, saveProgress } from "../store/storeHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import type {
  RunPlanningOptions,
  RunResumePlanOptions,
} from "./runPlanning.types.ts";
import {
  draftWithFreshConversation,
  finalizePendingDraft,
  recordAndEmitDecision,
} from "./runPlanningDraftHelpers.ts";
import {
  assertNotAborted,
  emitPlanningResult,
  renderReadBackReview,
} from "./runPlanningTerminalHelpers.ts";

type RunFlagDecisionOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  decision: "approved" | "declined";
  digest: string | undefined;
  signal: AbortSignal | undefined;
};

type ResumeDraftFinalizeOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
};

type RunResumeAnswersOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  action: { kind: "answers"; rawAnswers: string } | { kind: "assume-defaults" };
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
};

type CollectUnansweredOptions = {
  scope: WorkspaceScope;
  plan: SavedPlan;
  isInteractive: boolean;
  signal: AbortSignal | undefined;
};

type RunResumeContinueOptions = {
  scope: WorkspaceScope;
  plan: SavedPlan;
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
};

type DispatchResumeActionOptions = {
  scope: WorkspaceScope;
  plan: SavedPlan;
  action: PlanningResumeRequest["action"];
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
};

/** Carries a state-specific recovery command through CLI error reporting. */
function _createResumeError(
  options: Readonly<{ message: string; fix: string }>,
): Error & { fix: string } {
  return Object.assign(new Error(options.message), { fix: options.fix });
}

/** Rejects mutating resume actions after an approval or decline decision. */
function _assertNotDecided(plan: Readonly<SavedPlan>): void {
  if (plan.state === "approved" || plan.state === "declined") {
    throw new Error(
      `Decision already recorded for run ${plan.runId}. Only --status is permitted after a decision.`,
    );
  }
}

/** Handles offline `--approve <sha256>` or `--decline` resume actions. */
async function _runFlagDecision(
  options: Readonly<RunFlagDecisionOptions>,
): Promise<number> {
  const { scope, plan, decision, digest, signal } = options;
  _assertNotDecided(plan);
  if (plan.state !== "pending" || plan.draftSha256 === undefined) {
    throw new Error(
      `Run ${plan.runId} has no pending draft yet. Finish questions before deciding.`,
    );
  }
  return recordAndEmitDecision({
    scope,
    plan,
    decision,
    digest: decision === "approved" ? (digest ?? "") : plan.draftSha256,
    source: "flag",
    signal,
  });
}

/** Drafts via a fresh guarded child on resume and runs the review gate. */
async function _draftAndFinalizeOnResume(
  options: Readonly<ResumeDraftFinalizeOptions>,
): Promise<number> {
  const drafted = await draftWithFreshConversation({
    scope: options.scope,
    plan: options.plan,
    entry: options.runOptions.entry,
    env: options.runOptions.env,
    signal: options.runOptions.signal,
  });
  return finalizePendingDraft({
    scope: options.scope,
    plan: drafted,
    isInteractive: options.isInteractive,
    signal: options.runOptions.signal,
  });
}

/** Handles `--answers` or `--assume-defaults` resume actions. */
async function _runResumeAnswers(
  options: Readonly<RunResumeAnswersOptions>,
): Promise<number> {
  const { scope, plan, action, runOptions, isInteractive } = options;
  _assertNotDecided(plan);
  if (plan.state !== "questions") {
    throw new Error(
      `Run ${plan.runId} already has a pending draft. Use --approve, --decline, or --status.`,
    );
  }
  await revalidatePlan({ scope, plan });
  assertNotAborted(runOptions.signal);
  const nextResolutions = applyAnswers({
    questions: plan.progress.questions,
    resolutions: plan.progress.resolutions,
    ...(action.kind === "answers"
      ? { answers: action.rawAnswers }
      : { assumeDefaults: true }),
  });
  const updated = await saveProgress({
    scope,
    expected: plan,
    progress: { ...plan.progress, resolutions: nextResolutions },
  });
  assertNotAborted(runOptions.signal);
  if (updated.progress.resolutions.length < updated.progress.questions.length) {
    renderReadBackReview(updated);
    emitPlanningResult({ plan: updated, signal: runOptions.signal });
    return 0;
  }
  return _draftAndFinalizeOnResume({
    scope,
    plan: updated,
    runOptions,
    isInteractive,
  });
}

/** Collects remaining interactive questions on bare `--resume <id>`. */
async function _collectUnansweredOnResume(
  options: Readonly<CollectUnansweredOptions>,
): Promise<SavedPlan | undefined> {
  const { scope, plan, isInteractive, signal } = options;
  if (plan.progress.resolutions.length === plan.progress.questions.length) {
    return plan;
  }
  if (!isInteractive) {
    throw _createResumeError({
      message: `Questions remain for run ${plan.runId}. Pass --answers, --assume-defaults, or --status.`,
      fix: `Answer them with: ${buildNextCommandFromSavedPlan(plan)}`,
    });
  }
  assertNotAborted(signal);
  renderReadBackReview(plan);
  return collectInteractiveAnswers({ scope, plan, signal });
}

/** Handles bare `--resume <id>` (interactive continuation or draft retry). */
async function _runResumeContinue(
  options: Readonly<RunResumeContinueOptions>,
): Promise<number> {
  const { scope, plan, runOptions, isInteractive } = options;
  _assertNotDecided(plan);
  await revalidatePlan({ scope, plan });
  assertNotAborted(runOptions.signal);
  if (plan.state === "pending") {
    if (!isInteractive) {
      throw _createResumeError({
        message: `Draft is pending for run ${plan.runId}. Review it with --status before deciding.`,
        fix: `Review it with --status, then run: ${buildNextCommandFromSavedPlan(plan)}`,
      });
    }
    return finalizePendingDraft({
      scope,
      plan,
      isInteractive: true,
      signal: runOptions.signal,
    });
  }
  const answered = await _collectUnansweredOnResume({
    scope,
    plan,
    isInteractive,
    signal: runOptions.signal,
  });
  if (answered === undefined) {
    return 1;
  }
  return _draftAndFinalizeOnResume({
    scope,
    plan: answered,
    runOptions,
    isInteractive,
  });
}

/** Dispatches a validated `--resume <id>` action on a loaded `SavedPlan`. */
async function _dispatchResumeAction(
  options: Readonly<DispatchResumeActionOptions>,
): Promise<number> {
  const { scope, plan, action, runOptions, isInteractive } = options;
  assertNotAborted(runOptions.signal);
  if (action.kind === "status") {
    renderReadBackReview(plan);
    emitPlanningResult({ plan, signal: runOptions.signal });
    return 0;
  }
  if (action.kind === "approve" || action.kind === "decline") {
    return _runFlagDecision({
      scope,
      plan,
      decision: action.kind === "approve" ? "approved" : "declined",
      digest: action.kind === "approve" ? action.digest : undefined,
      signal: runOptions.signal,
    });
  }
  if (action.kind === "answers" || action.kind === "assume-defaults") {
    return _runResumeAnswers({
      scope,
      plan,
      action,
      runOptions,
      isInteractive,
    });
  }
  return _runResumeContinue({ scope, plan, runOptions, isInteractive });
}

/** Handles all `--resume <id>` planning invocations. */
export async function runResumePlan(
  options: Readonly<RunResumePlanOptions>,
): Promise<number> {
  const { request, runOptions, isInteractive, recordSavedRunId } = options;
  assertNotAborted(runOptions.signal);
  const scope = await createPlanningScope({
    cwd: runOptions.cwd,
    home: runOptions.home,
    env: runOptions.env,
    create: false,
  });
  assertNotAborted(runOptions.signal);
  const plan = await readPlan({ scope, id: request.runId });
  assertNotAborted(runOptions.signal);
  if (plan.state === "questions" || plan.state === "pending") {
    recordSavedRunId(plan.runId);
  }
  return _dispatchResumeAction({
    scope,
    plan,
    action: request.action,
    runOptions,
    isInteractive,
  });
}
