import type {
  BuildConversation,
  BuildProgress,
} from "../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../conversation/openBuildConversation.ts";
import type { StopRecord } from "../records/delivery.types.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { findNextStage } from "../schedule/findNextStage.ts";
import { closeConversation, saveStop } from "./buildStopHelpers.ts";
import {
  runTaskStage,
  type BuildSession,
  type TaskStage,
} from "./runTaskStage.ts";

/** Prints what the child does as one line. Its text is already escaped. */
function _reportProgress(
  context: DeliveryContext,
  progress: Readonly<BuildProgress>,
): void {
  if (progress.kind === "compaction") {
    context.report("  Shortening the conversation...");
    return;
  }
  const { name, target } = progress;
  context.report(`  ${target === undefined ? name : `${name} ${target}`}`);
}

/** Opens a guarded child for the build. */
async function _openConversation(
  context: DeliveryContext,
): Promise<BuildConversation> {
  const { entry, scope, signal, env, askConsent, getBuild } = context;
  return openBuildConversation({
    entry,
    scope,
    buildId: getBuild().record.buildId,
    askConsent,
    onProgress: (progress) => {
      _reportProgress(context, progress);
    },
    signal,
    env,
  });
}

/** Returns the next stage if it comes before the review. */
function _findTaskStage(context: DeliveryContext): TaskStage | undefined {
  const stage = findNextStage(context.getBuild().record);
  switch (stage.kind) {
    case "start":
    case "post-task-run":
      return { kind: stage.kind };
    case "task":
    case "measure-task":
      return { kind: stage.kind, taskIndex: stage.taskIndex };
    default:
      return undefined;
  }
}

/** Runs one stage after another until the review is next. */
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

/** Runs the stages before the review in one child, which is always closed. */
async function _runInOneConversation(context: DeliveryContext): Promise<void> {
  if (_findTaskStage(context) === undefined) {
    return;
  }
  const conversation = await _openConversation(context);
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
): Promise<StopRecord | undefined> {
  try {
    await _runInOneConversation(context);
    await context.save((record) => {
      return {
        ...record,
        state: "ready",
        finalRows: record.postTaskRows,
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
