import type { PlanTask } from "../../planning/records/records.types.ts";
import type { FrozenDraftRecord } from "../../planning/store/store.types.ts";

/** Largest first message of a build child, in UTF-8 bytes. */
export const MAX_FIRST_MESSAGE_BYTES = 96 * 1024;

/** The parts of an approved draft that a task message uses. */
export type TaskMessageDraft = Pick<
  FrozenDraftRecord,
  "spec" | "plan" | "selectedApproach" | "assumptions" | "findings"
>;

type TaskMessageOptions = {
  draft: Readonly<TaskMessageDraft>;
  /** Position of the current task in the plan, from 0. */
  taskIndex: number;
};

const _FIRST_MESSAGE_PREFIX = `You are building an approved plan, one task at a time. BUILD_DATA below holds the whole plan.

- Do only the task that currentTask names. The other tasks follow in later messages.
- If the wording of a task is unclear, the criteria win over it.
- Change only the files that the task lists, unless the task cannot be done without another file.
- Do nothing that the exclusions rule out.
- Magpie runs the declared checks after you finish, and shows you what failed. Never claim that a check passed.
- Magpie handles Git. Never stage, commit, switch branches, push, or open a pull request.
- When the task is done, stop and say in a few words what you changed.

BUILD_DATA=`;

const _NEXT_MESSAGE_PREFIX = `Here is the next task of the same plan. The rules from the first message still apply.

TASK_DATA=`;

/** Returns the task at a position in the plan. */
function _getTask(options: Readonly<TaskMessageOptions>): PlanTask {
  const task = options.draft.plan.tasks[options.taskIndex];
  if (task === undefined) {
    throw new Error(`The plan has no task ${options.taskIndex + 1}.`);
  }
  return task;
}

/** Builds the first message with only the first `findingCount` findings. */
function _buildWithFindings(
  options: Readonly<TaskMessageOptions & { findingCount: number }>,
): string {
  const { draft, findingCount } = options;
  const data = {
    goal: draft.spec.goal,
    chosenApproach: draft.selectedApproach,
    assumptions: draft.assumptions,
    criteria: draft.spec.criteria,
    exclusions: draft.spec.exclusions,
    findings: draft.findings.slice(0, findingCount),
    omittedFindings: draft.findings.length - findingCount,
    tasks: draft.plan.tasks,
    currentTask: _getTask(options).id,
  };
  return `${_FIRST_MESSAGE_PREFIX}${JSON.stringify(data)}`;
}

/** Drops findings from the end until the message fits. */
function _buildWithinLimit(
  options: Readonly<TaskMessageOptions & { findingCount: number }>,
): string {
  const message = _buildWithFindings(options);
  if (Buffer.byteLength(message, "utf8") <= MAX_FIRST_MESSAGE_BYTES) {
    return message;
  }
  if (options.findingCount === 0) {
    throw Object.assign(
      new Error("This plan is too long for one message to the model."),
      {
        fix: "Plan a smaller goal with `magpie --magpie-plan`, then build that.",
      },
    );
  }
  return _buildWithinLimit({
    ...options,
    findingCount: options.findingCount - 1,
  });
}

/**
 * Builds the first message of a build child: the rules and the whole plan.
 *
 * It holds at most 96 KiB. Findings are dropped from the end to fit, and
 * `omittedFindings` counts them. A plan that is too long without any findings
 * throws an error with a `fix`.
 */
export function buildFirstTaskMessage(
  options: Readonly<TaskMessageOptions>,
): string {
  return _buildWithinLimit({
    ...options,
    findingCount: options.draft.findings.length,
  });
}

/** Builds a later message: one task with the criteria that it links. */
export function buildNextTaskMessage(
  options: Readonly<TaskMessageOptions>,
): string {
  const task = _getTask(options);
  const criterionIds = new Set(
    task.links.map((link) => {
      return link.criterionId;
    }),
  );
  const data = {
    task,
    criteria: options.draft.spec.criteria.filter((criterion) => {
      return criterionIds.has(criterion.id);
    }),
  };
  return `${_NEXT_MESSAGE_PREFIX}${JSON.stringify(data)}`;
}
