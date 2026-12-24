import { Output } from "@avandar/aiviary-core";
import { verifyFindings } from "../citations/citationsHelpers.ts";
import type { Conversation } from "../conversation/conversation.types.ts";
import { openConversation } from "../conversation/openConversation.ts";
import {
  createPostCommitInterruptError,
  decidePlan,
} from "../decision/decisionHelpers.ts";
import { parseDraft, parseExploration } from "../records/recordsHelpers.ts";
import type { PlanProgressInput, SavedPlan } from "../store/store.types.ts";
import { publishDraft, saveProgress } from "../store/storeHelpers.ts";
import type {
  DraftOnConversationOptions,
  DraftWithFreshConversationOptions,
  FinalizePendingDraftOptions,
  NewPlanRunContext,
  RecordDecisionOptions,
} from "./runPlanning.types.ts";
import {
  buildDraftPromptFromProgress,
  buildExplorationPromptFromInputs,
  extractSafeCheckIds,
} from "./runPlanningPromptHelpers.ts";
import {
  assertNotAborted,
  emitPlanningResult,
  renderReadBackReview,
  selectOptionWithAbort,
} from "./runPlanningTerminalHelpers.ts";

const _APPROVAL_MENU_LABELS = [
  "Leave pending",
  "Approve this spec and plan",
  "Decline",
] as const;

/** Records an approved or declined decision, prints status, emits JSON. */
export async function recordAndEmitDecision(
  options: Readonly<RecordDecisionOptions>,
): Promise<number> {
  assertNotAborted(options.signal);
  const decided = await decidePlan({
    scope: options.scope,
    expected: options.plan,
    decision: options.decision,
    digest: options.digest,
    source: options.source,
    signal: options.signal,
  });
  if (options.signal?.aborted) {
    throw createPostCommitInterruptError({
      plan: decided,
      cause: options.signal.reason,
    });
  }
  if (options.decision === "approved") {
    Output.success(
      `Approved spec and plan for run ${decided.runId}. Receipt saved; no build started.`,
    );
  } else {
    Output.warning(`Declined spec and plan for run ${decided.runId}.`);
  }
  if (options.signal?.aborted) {
    throw createPostCommitInterruptError({
      plan: decided,
      cause: options.signal.reason,
    });
  }
  emitPlanningResult({ plan: decided, signal: options.signal });
  return 0;
}

/** Runs the single approval gate on terminals or stops pending off-terminal. */
export async function finalizePendingDraft(
  options: Readonly<FinalizePendingDraftOptions>,
): Promise<number> {
  const { scope, plan, isInteractive, signal } = options;
  assertNotAborted(signal);
  renderReadBackReview(plan);
  if (!isInteractive) {
    emitPlanningResult({ plan, signal });
    return 0;
  }
  const choice = await selectOptionWithAbort({
    title: "Review decision",
    labels: _APPROVAL_MENU_LABELS,
    signal,
  });
  if (choice === undefined) {
    Output.error({
      command: "magpie --magpie-plan",
      message: "Review decision cancelled; draft left pending.",
      fix: `Resume later with: magpie --magpie-plan --resume ${plan.runId}`,
    });
    return 1;
  }
  if (choice === 0) {
    assertNotAborted(signal);
    Output.warning(`Draft left pending for run ${plan.runId}.`);
    emitPlanningResult({ plan, signal });
    return 0;
  }
  if (plan.draftSha256 === undefined) {
    throw new Error("Pending plan is missing its verified draft SHA-256.");
  }
  return recordAndEmitDecision({
    scope,
    plan,
    decision: choice === 1 ? "approved" : "declined",
    digest: plan.draftSha256,
    source: "terminal",
    signal,
  });
}

/** Drafts Stage 2 on an active conversation, closes child, and publishes. */
export async function draftAndPublishOnConversation(
  options: Readonly<DraftOnConversationOptions>,
): Promise<SavedPlan> {
  assertNotAborted(options.signal);
  Output.progress("Drafting spec and implementation plan...");
  const draftReply = await options.conversation.prompt(
    buildDraftPromptFromProgress(options.plan.progress),
  );
  assertNotAborted(options.signal);
  const draft = parseDraft({
    text: draftReply.text,
    checkIds: extractSafeCheckIds(options.plan.progress.declarations),
  });
  await options.conversation.close();
  assertNotAborted(options.signal);
  const drafted = await publishDraft({
    scope: options.scope,
    expected: options.plan,
    draft,
  });
  assertNotAborted(options.signal);
  return drafted;
}

/** Opens a fresh guarded child exclusively for Stage 2 drafting on resume. */
export async function draftWithFreshConversation(
  options: Readonly<DraftWithFreshConversationOptions>,
): Promise<SavedPlan> {
  assertNotAborted(options.signal);
  Output.progress("Opening read-only planning session for drafting...");
  const conversation = await openConversation({
    entry: options.entry,
    scope: options.scope,
    runId: options.plan.runId,
    env: options.env,
    signal: options.signal,
  });
  try {
    return await draftAndPublishOnConversation({
      scope: options.scope,
      plan: options.plan,
      conversation,
      signal: options.signal,
    });
  } finally {
    await conversation.close().catch(() => {
      return undefined;
    });
  }
}

/** Runs Stage 1 exploration, verifies citations, and creates initial state. */
export async function exploreInConversation(
  options: Readonly<{
    context: Readonly<NewPlanRunContext>;
    conversation: Conversation;
  }>,
): Promise<PlanProgressInput> {
  const { context, conversation } = options;
  assertNotAborted(context.signal);
  Output.progress("Exploring workspace in read-only planning session...");
  const exploreReply = await conversation.prompt(
    buildExplorationPromptFromInputs({
      goal: context.goal,
      depth: context.depth,
      declarations: context.declarations,
      tree: context.tree,
      baseline: context.baseline,
    }),
  );
  assertNotAborted(context.signal);
  const exploration = parseExploration({
    text: exploreReply.text,
    depth: context.depth,
  });
  await verifyFindings({
    scope: context.scope,
    findings: exploration.findings,
    reads: exploreReply.reads,
  });
  assertNotAborted(context.signal);
  return {
    runId: context.runId,
    inputs: { goal: context.goal, depth: context.depth },
    tree: context.tree,
    declarations: context.declarations,
    ...(context.baseline !== undefined ? { baseline: context.baseline } : {}),
    findings: exploration.findings,
    questions: exploration.questions,
    resolutions: [],
  };
}

/** Closes conversation, saves progress, renders review, and emits pause. */
export async function pauseAfterExploration(
  options: Readonly<{
    context: Readonly<NewPlanRunContext>;
    initialProgress: PlanProgressInput;
    conversation: Conversation;
  }>,
): Promise<number> {
  const { context, initialProgress, conversation } = options;
  await conversation.close();
  assertNotAborted(context.signal);
  const saved = await saveProgress({
    scope: context.scope,
    progress: initialProgress,
  });
  context.recordSavedRunId(saved.runId);
  assertNotAborted(context.signal);
  renderReadBackReview(saved);
  emitPlanningResult({ plan: saved, signal: context.signal });
  return 0;
}
