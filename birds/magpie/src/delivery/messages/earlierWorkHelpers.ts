import { compareCodeUnits } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { TaskId } from "../../planning/records/records.types.ts";
import type { BuildRecord, TreeChange } from "../records/delivery.types.ts";

/** What earlier conversations of the same build left behind. */
export type EarlierWork = {
  finishedTasks: TaskId[];
  /** The last accepted change of each path, by path. */
  acceptedChanges: TreeChange[];
};

/**
 * Finds what a new conversation has to know before it starts a task.
 *
 * Returns `undefined` for a build that has not been resumed: its first task has
 * no earlier attempt, and nobody accepted any changes.
 */
export function findEarlierWork(
  options: Readonly<{ record: Readonly<BuildRecord>; taskIndex: number }>,
): EarlierWork | undefined {
  const { record, taskIndex } = options;
  const { tasks, steps, handEdits } = record;
  const wasStarted = steps.some((step) => {
    return step.label === tasks[taskIndex]?.taskId;
  });
  const changeByPath = new Map(
    handEdits
      .flatMap((edit) => {
        return edit.changes;
      })
      .map((change) => {
        return [change.path, change];
      }),
  );
  if (taskIndex === 0 && !wasStarted && changeByPath.size === 0) {
    return undefined;
  }
  return {
    finishedTasks: tasks.slice(0, taskIndex).map((task) => {
      return task.taskId;
    }),
    acceptedChanges: Array.from(changeByPath.values()).sort((left, right) => {
      return compareCodeUnits(left.path, right.path);
    }),
  };
}
