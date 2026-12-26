import type { RoundRecord } from "../records/delivery.types.ts";
import { reproduceFindings } from "../review/reproduceFindings.ts";
import { runReview } from "../review/runReview.ts";
import { saveRound } from "../review/saveRound.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { findNextStage } from "../schedule/findNextStage.ts";
import { decideAfterRound } from "../schedule/reviewLoopHelpers.ts";
import type { Stage } from "../schedule/schedule.types.ts";
import { planFinalChecks } from "../schedule/scheduleHelpers.ts";
import { assertNotInterrupted, closeConversation } from "./buildStopHelpers.ts";
import { openStageConversation } from "./openStageConversation.ts";
import { runFixStage } from "./runFixStage.ts";
import { runTaskStage } from "./runTaskStage.ts";
import { finishPendingUndo } from "./undoRejectedFix.ts";

/** A stage between the post-task run and the final run. */
type ReviewStage = Extract<
  Stage,
  { kind: "undo" | "review" | "reproduce" | "fix" }
>;

/** Returns the round that a build is in. */
function _getLatestRound(context: DeliveryContext): RoundRecord {
  const round = context.getBuild().record.rounds.at(-1);
  if (round === undefined) {
    throw new Error("No review round has been recorded.");
  }
  return round;
}

/** Fixes the finding that a stage names. */
async function _runFix(
  options: Readonly<{ context: DeliveryContext; findingId: string }>,
): Promise<void> {
  const { context, findingId } = options;
  const round = _getLatestRound(context);
  const finding = round.findings.find((candidate) => {
    return candidate.id === findingId;
  });
  if (finding === undefined) {
    throw new Error(`The review has no finding ${findingId}.`);
  }
  await runFixStage({ context, round, finding });
}

/** Runs one stage. Each one opens and closes a child of its own. */
async function _runReviewStage(
  options: Readonly<{ context: DeliveryContext; stage: Readonly<ReviewStage> }>,
): Promise<void> {
  const { context, stage } = options;
  switch (stage.kind) {
    case "undo":
      return finishPendingUndo(context);
    case "review":
      await runReview({ context, round: stage.round });
      return;
    case "reproduce":
      await reproduceFindings({ context, round: _getLatestRound(context) });
      return;
    case "fix":
      return _runFix({ context, findingId: stage.findingId });
  }
}

/** Saves and prints why no other round follows. A repeated call does nothing. */
async function _endReviewLoop(context: DeliveryContext): Promise<void> {
  const round = _getLatestRound(context);
  const decision = decideAfterRound(context.getBuild().record);
  if (round.endReason !== undefined || decision.kind !== "final") {
    return;
  }
  const { reason } = decision;
  await saveRound({
    context,
    round: {
      ...round,
      status: round.status === "open" ? "ended" : round.status,
      endReason: reason,
    },
  });
  context.report(`The review is over. ${reason}`);
}

/**
 * Reviews the changes and fixes what the review proves, in at most two rounds.
 *
 * Every stage is saved, so a resumed build goes on with the first unfinished
 * one. A finding is `fixed`, `open`, or `unverified` when this returns.
 */
export async function runReviewRounds(context: DeliveryContext): Promise<void> {
  const stage = findNextStage(context.getBuild().record);
  switch (stage.kind) {
    case "undo":
    case "review":
    case "reproduce":
    case "fix":
      assertNotInterrupted(context);
      await _runReviewStage({ context, stage });
      return runReviewRounds(context);
    case "final-run":
    case "handoff":
      return _endReviewLoop(context);
    default:
      throw new Error(`A review cannot start while ${stage.kind} is due.`);
  }
}

/**
 * Runs every declared check and the command of every kept fix once more.
 *
 * A check that must pass and does not stops the build. Without any check there
 * is nothing to run, so the build saves an empty result.
 */
export async function runFinalChecks(context: DeliveryContext): Promise<void> {
  const { record } = context.getBuild();
  if (findNextStage(record).kind !== "final-run") {
    return;
  }
  assertNotInterrupted(context);
  if (planFinalChecks(record).checks.length === 0) {
    await context.save((currentRecord) => {
      return { ...currentRecord, finalRows: [], isRerunDue: false };
    });
    return;
  }
  const conversation = await openStageConversation(context);
  try {
    await runTaskStage({
      session: { context, conversation, hasPlan: false },
      stage: { kind: "final-run" },
    });
  } finally {
    await closeConversation(conversation);
  }
}
