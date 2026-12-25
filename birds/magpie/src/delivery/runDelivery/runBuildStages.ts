import type { RoundRecord } from "../records/delivery.types.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { findNextStage } from "../schedule/findNextStage.ts";
import type { Stage } from "../schedule/schedule.types.ts";
import { closeConversation, saveStop } from "./buildStopHelpers.ts";
import { openStageConversation } from "./openStageConversation.ts";
import type { SavedStop } from "./runDelivery.types.ts";
import {
  runTaskStage,
  type BuildSession,
  type TaskStage,
} from "./runTaskStage.ts";

/**
 * Stands for the review, which does not exist yet.
 *
 * With it, a build whose tasks are done goes straight to its final run.
 */
const _SKIPPED_REVIEW: RoundRecord = {
  round: 1,
  status: "incomplete",
  findings: [],
  leftOutOfDiff: [],
};

/** Finds the next unfinished stage, without the review. */
function _findStage(context: DeliveryContext): Stage {
  return findNextStage({
    ...context.getBuild().record,
    rounds: [_SKIPPED_REVIEW],
  });
}

/** Returns the next stage if it runs in the build child. */
function _findTaskStage(context: DeliveryContext): TaskStage | undefined {
  const stage = _findStage(context);
  switch (stage.kind) {
    case "start":
    case "rerun":
    case "post-task-run":
    case "final-run":
      return { kind: stage.kind };
    case "task":
    case "measure-task":
      return { kind: stage.kind, taskIndex: stage.taskIndex };
    default:
      return undefined;
  }
}

/** Runs one stage after another until none is left. */
async function _runTaskStages(session: BuildSession): Promise<void> {
  const { context } = session;
  const stage = _findTaskStage(context);
  if (stage === undefined) {
    return;
  }
  if (context.signal.aborted) {
    throw new Error("The build was interrupted.");
  }
  await runTaskStage({ session, stage });
  await _runTaskStages(session);
}

/** Runs the stages that are left in one child, which is always closed. */
async function _runInOneConversation(context: DeliveryContext): Promise<void> {
  if (_findTaskStage(context) === undefined) {
    return;
  }
  const conversation = await openStageConversation(context);
  try {
    await _runTaskStages({ context, conversation, hasPlan: false });
  } finally {
    await closeConversation(conversation);
  }
}

/**
 * Carries a build on from its next unfinished stage until it is `ready`.
 *
 * Returns why it stopped, or `undefined`. Either way the result is saved and no
 * child is left. The caller holds the workspace lock.
 */
export async function runBuildStages(
  context: DeliveryContext,
): Promise<SavedStop | undefined> {
  try {
    await _runInOneConversation(context);
    await context.save((record) => {
      return {
        ...record,
        state: "ready",
        stop: undefined,
      };
    });
    return undefined;
  } catch (error: unknown) {
    return saveStop({
      context,
      error,
      stage: buildStageLabel(_findStage(context)),
    });
  }
}
