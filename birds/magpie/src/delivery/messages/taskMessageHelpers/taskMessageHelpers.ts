import type { PlanTask } from "../../../planning/records/records.types.ts";
import type { FrozenDraftRecord } from "../../../planning/store/store.types.ts";
import type { EarlierWork } from "../earlierWorkHelpers/earlierWorkHelpers.ts";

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

type FirstTaskMessageOptions = TaskMessageOptions & {
  /** What a resumed build did before this conversation. */
  earlierWork?: Readonly<EarlierWork>;
};

type MessageCounts = { findingCount: number; changeCount: number };

const _FIRST_MESSAGE_RULES = `You are building an approved plan, one task at a time. BUILD_DATA below holds the whole plan.

- Do only the task that currentTask names. The other tasks follow in later messages.
- If the wording of a task is unclear, the criteria win over it.
- Change only the files that the task lists, unless the task cannot be done without another file.
- Do nothing that the exclusions rule out.
- Magpie runs the declared checks after you finish, and shows you what failed. Never claim that a check passed.
- Magpie handles Git. Never stage, commit, switch branches, push, or open a pull request.
- When the task is done, stop and say in a few words what you changed.`;

const _EARLIER_WORK_RULES = `
- An earlier session worked on this plan. The tasks in finishedTasks are done, so do not repeat them.
- The files may already hold a part of currentTask. Read them before you change them.
- A person accepted the changes in acceptedChanges. Keep them: never undo or overwrite them.`;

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

/** Builds the first message with only so many findings and changes. */
function _buildWithCounts(
  options: Readonly<FirstTaskMessageOptions & MessageCounts>,
): string {
  const { draft, earlierWork, findingCount, changeCount } = options;
  const taskData = {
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
  if (earlierWork === undefined) {
    return `${_FIRST_MESSAGE_RULES}\n\nBUILD_DATA=${JSON.stringify(taskData)}`;
  }
  const { finishedTasks, acceptedChanges } = earlierWork;
  const resumedData = {
    ...taskData,
    finishedTasks,
    acceptedChanges: acceptedChanges.slice(0, changeCount),
    omittedAcceptedChanges: acceptedChanges.length - changeCount,
  };
  return `${_FIRST_MESSAGE_RULES}${_EARLIER_WORK_RULES}\n\nBUILD_DATA=${JSON.stringify(resumedData)}`;
}

/** Checks a message against the limit in bytes. */
function _doesFit(message: string): boolean {
  return Buffer.byteLength(message, "utf8") <= MAX_FIRST_MESSAGE_BYTES;
}

/** Finds the largest count that fits, or `lowest` if none does. */
function _findLargestCount(
  options: Readonly<{
    lowest: number;
    highest: number;
    fits: (count: number) => boolean;
  }>,
): number {
  const { lowest, highest, fits } = options;
  if (lowest === highest) {
    return lowest;
  }
  const middle = Math.ceil((lowest + highest) / 2);
  return fits(middle)
    ? _findLargestCount({ ...options, lowest: middle })
    : _findLargestCount({ ...options, highest: middle - 1 });
}

/**
 * Builds the first message of a build child: the rules and the whole plan.
 *
 * It holds at most 96 KiB. Findings are dropped from the end to fit, and then
 * accepted changes. `omittedFindings` and `omittedAcceptedChanges` count them.
 * A plan that is too long without both throws an error with a `fix`.
 */
export function buildFirstTaskMessage(
  options: Readonly<FirstTaskMessageOptions>,
): string {
  const { draft, earlierWork } = options;
  const numChanges = earlierWork?.acceptedChanges.length ?? 0;
  const buildMessageWithCounts = (counts: Readonly<MessageCounts>): string => {
    return _buildWithCounts({ ...options, ...counts });
  };
  const findingCount = _findLargestCount({
    lowest: 0,
    highest: draft.findings.length,
    fits: (count) => {
      return _doesFit(
        buildMessageWithCounts({
          findingCount: count,
          changeCount: numChanges,
        }),
      );
    },
  });
  const changeCount = _findLargestCount({
    lowest: 0,
    highest: numChanges,
    fits: (count) => {
      return _doesFit(
        buildMessageWithCounts({ findingCount, changeCount: count }),
      );
    },
  });
  const message = buildMessageWithCounts({ findingCount, changeCount });
  if (!_doesFit(message)) {
    throw Object.assign(
      new Error("This plan is too long for one message to the model."),
      {
        fix: "Plan a smaller goal with `magpie --magpie-plan`, then build that.",
      },
    );
  }
  return message;
}

/**
 * Refuses a plan that the model could not be given at every point of a build.
 *
 * The longest first message is the one of a resume before the last task.
 */
export function assertPlanFitsFirstMessage(
  draft: Readonly<TaskMessageDraft>,
): void {
  const { tasks } = draft.plan;
  buildFirstTaskMessage({
    draft,
    taskIndex: tasks.length - 1,
    earlierWork: {
      finishedTasks: tasks.map((task) => {
        return task.id;
      }),
      acceptedChanges: [],
    },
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
  const taskData = {
    task,
    criteria: options.draft.spec.criteria.filter((criterion) => {
      return criterionIds.has(criterion.id);
    }),
  };
  return `${_NEXT_MESSAGE_PREFIX}${JSON.stringify(taskData)}`;
}
