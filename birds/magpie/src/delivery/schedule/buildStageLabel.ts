import type { Stage } from "./schedule.types.ts";
import { POST_TASK_RUN_LABEL } from "./scheduleHelpers/scheduleHelpers.ts";

/** Label of the run that measures every check before the first task. */
export const STARTING_RUN_LABEL = "starting run";

/**
 * Names a stage for people and for the steps it runs.
 *
 * A task's own step must have the task ID as its label, because the final run
 * finds the checks of each task through it.
 */
export function buildStageLabel(stage: Readonly<Stage>): string {
  switch (stage.kind) {
    case "start":
      return STARTING_RUN_LABEL;
    case "rerun":
      return "rerun after accepted changes";
    case "task":
      return `T${stage.taskIndex + 1}`;
    case "measure-task":
      return `measure T${stage.taskIndex + 1}`;
    case "post-task-run":
      return POST_TASK_RUN_LABEL;
    case "review":
      return `review round ${stage.round}`;
    case "undo":
    case "reproduce":
    case "fix":
      return `${stage.kind} ${stage.findingId}`;
    case "final-run":
      return "final run";
    case "handoff":
    case "done":
      return stage.kind;
  }
}
