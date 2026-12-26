import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import { sanitizeReasonText } from "../../guards/evidence/completion/completionHelpers.ts";
import type { BuildConversation } from "../conversation/buildConversation.types.ts";
import type { StepRecord, StopRecord } from "../records/delivery.types.ts";
import { buildStepFix } from "../runStep/buildStepFix/buildStepFix.ts";
import { BuildStopError } from "../runStep/buildStopError.ts";
import type { DeliveryContext, StepResult } from "../runStep/runStep.types.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import type { SavedStop } from "./runDelivery.types.ts";
import { createTasksWithPaths } from "./taskPathHelpers.ts";

type StopAfterStepOptions = {
  context: DeliveryContext;
  conversation: BuildConversation;
  result: StepResult;
  /** Replaces the step's own reason. It must be safe to print. */
  reason?: string;
  /** Replaces the checks that the step's own rows blame. */
  failingIds?: readonly string[];
};

/**
 * Names the checks that kept a step from being good enough.
 *
 * A measurement may show a failing check, so there only a check without a
 * result counts.
 */
function _findProblemIds(step: Readonly<StepRecord>): string[] {
  return step.rows.flatMap((row) => {
    const isProblem =
      step.kind === "measurement"
        ? row.exitCode === undefined
        : row.exitCode !== 0;
    return isProblem ? [row.id] : [];
  });
}

/** Turns any thrown value into text that is safe to print and save. */
export function errorToReason(error: unknown): string {
  return sanitizeReasonText({
    rawReason: error instanceof Error ? error.message : String(error),
    fallback: "Unknown error.",
  });
}

/** Stops a build between two stages if the person interrupted it. */
export function assertNotInterrupted(
  context: Readonly<Pick<DeliveryContext, "signal">>,
): void {
  if (context.signal.aborted) {
    throw new Error("The build was interrupted.");
  }
}

/** Closes a child, which must never keep a build from stopping. */
export async function closeConversation(
  conversation: Readonly<Pick<BuildConversation, "close">>,
): Promise<void> {
  await conversation.close().catch(() => {
    return undefined;
  });
}

/**
 * Reads the files again once the child is gone, and saves them.
 *
 * A command that the model left running can still write after its step. Those
 * files are the build's own work, so a resume must not ask about them. A
 * measurement writes nothing, so after one the older files stay and a resume
 * shows the difference. The same goes for files that the step kept itself.
 */
async function _saveFilesAfterExit(
  options: Readonly<{ context: DeliveryContext; step: Readonly<StepRecord> }>,
): Promise<void> {
  const { context, step } = options;
  const { savedTree: retained, isTreeSaved } = context.getBuild().record;
  if (!isTreeSaved) {
    return;
  }
  const files = await captureTreeState({
    scope: context.scope,
    retained,
  }).catch(() => {
    return undefined;
  });
  const isUnexplained =
    files !== undefined &&
    retained !== undefined &&
    step.kind === "measurement" &&
    diffTreeStates({ before: retained, after: files }).length > 0;
  await context.save((record) => {
    return files === undefined || isUnexplained
      ? { ...record, isTreeSaved: false }
      : { ...record, savedTree: files, isTreeSaved: true };
  });
}

/**
 * Ends the build after a step whose result is not good enough.
 *
 * Closes the child first, so that the saved files are the last ones.
 */
export async function stopAfterStep(
  options: Readonly<StopAfterStepOptions>,
): Promise<never> {
  const { context, conversation, result } = options;
  const { step } = result;
  const { failingIds = _findProblemIds(step) } = options;
  await closeConversation(conversation);
  await _saveFilesAfterExit({ context, step });
  throw new BuildStopError({
    stop: {
      stage: step.label,
      reason:
        options.reason ?? result.reason ?? `The step ended as ${step.outcome}.`,
      fix: buildStepFix({
        record: context.getBuild().record,
        evidence: result.evidence,
      }),
      failingIds: [...failingIds],
    },
    guardRunId: step.guardRunId,
  });
}

/**
 * Saves a build as stopped and returns why.
 *
 * Any error stops a build, so that no failure can leave it `running`. If even
 * this cannot be saved, the returned reason says so.
 */
export async function saveStop(
  options: Readonly<{
    context: DeliveryContext;
    error: unknown;
    /** Where the build was, unless the error knows it better. */
    stage: string;
  }>,
): Promise<SavedStop> {
  const { context, error, stage } = options;
  const stopGuardRunId =
    error instanceof BuildStopError ? error.guardRunId : undefined;
  const stop: StopRecord =
    error instanceof BuildStopError
      ? error.stop
      : {
          stage,
          reason: errorToReason(error),
          fix: buildResumeFix(context.getBuild().record),
          failingIds: [],
        };
  const { tasks: planTasks } = context.plan.draft.plan;
  try {
    await context.save((record) => {
      return {
        ...record,
        state: "stopped",
        tasks: createTasksWithPaths({ record, planTasks }),
        stop,
      };
    });
    return { stop, stopGuardRunId };
  } catch (saveError: unknown) {
    const reason = `${stop.reason} Magpie could not save this stop: ${errorToReason(saveError)}`;
    return { stop: { ...stop, reason }, stopGuardRunId };
  }
}
