import { createHandoff } from "../handoff/createHandoff.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { findNextStage } from "../schedule/findNextStage/findNextStage.ts";
import {
  assertNotInterrupted,
  closeConversation,
  saveStop,
} from "./buildStopHelpers.ts";
import { openStageConversation } from "./openStageConversation.ts";
import type { SavedStop } from "./runDelivery.types.ts";
import { runFinalChecks, runReviewRounds } from "./runReviewRounds.ts";
import {
  runTaskStage,
  type BuildSession,
  type TaskStage,
} from "./runTaskStage/runTaskStage.ts";

/** Returns the next stage if it belongs to the plan's tasks. */
function _findTaskStage(context: DeliveryContext): TaskStage | undefined {
  const stage = findNextStage(context.getBuild().record);
  switch (stage.kind) {
    case "start":
    case "rerun":
    case "post-task-run":
      return { kind: stage.kind };
    case "task":
    case "measure-task":
      return { kind: stage.kind, taskIndex: stage.taskIndex };
    default:
      return undefined;
  }
}

/** Runs one stage after another until the tasks and their last run are done. */
async function _runTaskStages(session: BuildSession): Promise<void> {
  const { context } = session;
  const stage = _findTaskStage(context);
  if (stage === undefined) {
    return;
  }
  assertNotInterrupted(context);
  await runTaskStage({ session, stage });
  await _runTaskStages(session);
}

/** Runs the tasks that are left in one child, which is always closed. */
async function _runTasksInOneConversation(
  context: DeliveryContext,
): Promise<void> {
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
    await _runTasksInOneConversation(context);
    await runReviewRounds(context);
    await runFinalChecks(context);
    await createHandoff(context);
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
      stage: buildStageLabel(findNextStage(context.getBuild().record)),
    });
  }
}
