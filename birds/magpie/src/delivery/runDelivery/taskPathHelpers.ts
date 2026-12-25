import type { PlanTask } from "../../planning/records/records.types.ts";
import type { BuildRecord, TaskRecord } from "../records/delivery.types.ts";

/**
 * Recomputes which files each task changed, and which of them are not in its
 * plan.
 *
 * It reads the task's own steps, so an attempt that failed counts too.
 */
export function createTasksWithPaths(
  options: Readonly<{
    record: Readonly<BuildRecord>;
    planTasks: readonly PlanTask[];
  }>,
): TaskRecord[] {
  const { record, planTasks } = options;
  return record.tasks.map((task) => {
    const paths = record.steps.flatMap((step) => {
      return step.label === task.taskId
        ? step.changes.map((change) => {
            return change.path;
          })
        : [];
    });
    const changedPaths = Array.from(new Set(paths)).sort();
    const plannedPaths =
      planTasks.find((planTask) => {
        return planTask.id === task.taskId;
      })?.files ?? [];
    return {
      ...task,
      changedPaths,
      outsidePlan: changedPaths.filter((path) => {
        return !plannedPaths.includes(path);
      }),
    };
  });
}
