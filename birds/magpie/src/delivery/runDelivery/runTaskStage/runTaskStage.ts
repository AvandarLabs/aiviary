import { escapeForDisplay } from "../../../guards/safety/safetyConfirmHelpers.ts";
import type { PlanTask } from "../../../planning/records/records.types.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import { findEarlierWork } from "../../messages/earlierWorkHelpers/earlierWorkHelpers.ts";
import {
  buildFirstTaskMessage,
  buildNextTaskMessage,
} from "../../messages/taskMessageHelpers/taskMessageHelpers.ts";
import type { CheckRow, TaskRecord } from "../../records/delivery.types.ts";
import {
  formatCheckRow,
  formatPaths,
} from "../../report/reportFormatHelpers.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { runStep } from "../../runStep/runStep.ts";
import { buildStageLabel } from "../../schedule/buildStageLabel.ts";
import type { TaskCheckPlan } from "../../schedule/schedule.types.ts";
import {
  planChecksForTask,
  planFinalChecks,
} from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import { stopAfterStep } from "../buildStopHelpers.ts";
import { createTasksWithPaths } from "../taskPathHelpers.ts";

/** One open build child and what it has been told. */
export type BuildSession = {
  readonly context: DeliveryContext;
  readonly conversation: BuildConversation;
  /** Whether the child has the plan, so a task needs only a short message. */
  hasPlan: boolean;
};

/** A run of every declared check that must prove the result. */
type FullRunKind = "post-task-run" | "final-run";

/** A stage that runs in the build child. */
export type TaskStage =
  | { kind: "start" | "rerun" | FullRunKind }
  | { kind: "task" | "measure-task"; taskIndex: number };

type TaskPosition = { session: BuildSession; taskIndex: number };

const _FULL_RUN_NOTICES: Readonly<Record<FullRunKind, string>> = {
  "post-task-run": "Running every declared check after the last task...",
  "final-run": "Running every check on the final files...",
};

/** Prints one line per check result. */
export function reportRows(
  options: Readonly<{ context: DeliveryContext; rows: readonly CheckRow[] }>,
): void {
  const { context, rows } = options;
  rows.forEach((row) => {
    context.report(`  ${row.id}: ${formatCheckRow(row)}`);
  });
}

/** Runs a measurement and stops the build if it was cut off. */
async function _measure(
  options: Readonly<{
    session: BuildSession;
    label: string;
    checks: TaskCheckPlan["measured"];
  }>,
): Promise<StepResult> {
  const { session, label, checks } = options;
  const { context, conversation } = session;
  const result = await runStep({
    context,
    conversation,
    label,
    kind: "measurement",
    checks,
  });
  reportRows({ context, rows: result.step.rows });
  return result.step.outcome === "measured"
    ? result
    : stopAfterStep({ context, conversation, result });
}

/** Checks whether every check of a run has an exit code and its output. */
function _hasEveryResult(
  options: Readonly<{
    checks: TaskCheckPlan["measured"];
    result: Readonly<StepResult>;
  }>,
): boolean {
  const { checks, result } = options;
  return checks.length === 0 || result.evidence?.isComplete === true;
}

/** Measures every declared check, and stops the build if one has no result. */
async function _measureEveryCheck(
  options: Readonly<{ session: BuildSession; label: string }>,
): Promise<StepResult> {
  const { session, label } = options;
  const { context, conversation } = session;
  const { checks } = context.getBuild().record;
  const result = await _measure({ session, label, checks });
  return _hasEveryResult({ checks, result })
    ? result
    : stopAfterStep({ context, conversation, result });
}

/**
 * Measures every check before the first task.
 *
 * Every check needs a result, because the plan for the later checks depends on
 * which ones passed here.
 */
async function _runStart(session: BuildSession): Promise<void> {
  const { context } = session;
  context.report("Running every declared check before the first task...");
  const { step } = await _measureEveryCheck({
    session,
    label: buildStageLabel({ kind: "start" }),
  });
  await context.save((record) => {
    return {
      ...record,
      startRows: step.rows,
      startTree: record.savedTree,
      isRerunDue: false,
    };
  });
}

/**
 * Repeats every declared check on files that a person accepted.
 *
 * A check may fail here, because the unfinished work can still repair it. One
 * without a result stops the build, and the run stays due.
 */
async function _runRerun(session: BuildSession): Promise<void> {
  const { context } = session;
  context.report("Running every declared check on the accepted changes...");
  await _measureEveryCheck({
    session,
    label: buildStageLabel({ kind: "rerun" }),
  });
  await context.save((record) => {
    return { ...record, isRerunDue: false };
  });
}

/** Returns a task of the plan with its checks. */
function _planTask(
  options: Readonly<TaskPosition>,
): TaskCheckPlan & { task: PlanTask } {
  const { session, taskIndex } = options;
  const { plan, getBuild } = session.context;
  const { tasks } = plan.draft.plan;
  const { checks, startRows = [] } = getBuild().record;
  const task = tasks[taskIndex];
  if (task === undefined) {
    throw new Error(`The plan has no task ${taskIndex + 1}.`);
  }
  return {
    task,
    ...planChecksForTask({ tasks, taskIndex, checks, startRows }),
  };
}

/** Saves the progress of one task, with the files that it changed so far. */
async function _saveTask(
  options: Readonly<TaskPosition & { progress: Partial<TaskRecord> }>,
): Promise<TaskRecord> {
  const { session, taskIndex, progress } = options;
  const { context } = session;
  const { tasks: planTasks } = context.plan.draft.plan;
  await context.save((record) => {
    return {
      ...record,
      tasks: createTasksWithPaths({ record, planTasks }).map((task, index) => {
        return index === taskIndex ? { ...task, ...progress } : task;
      }),
    };
  });
  const savedTask = context.getBuild().record.tasks[taskIndex];
  if (savedTask === undefined) {
    throw new Error(`The build has no task ${taskIndex + 1}.`);
  }
  return savedTask;
}

/** Says what a task proved and which of its changes were not planned. */
function _reportTask(
  options: Readonly<{ context: DeliveryContext; task: Readonly<TaskRecord> }>,
): void {
  const { context, task } = options;
  const { taskId, isVerified, changedPaths, outsidePlan } = task;
  context.report(
    isVerified
      ? `${taskId} is built, and its checks pass.`
      : `${taskId} is built. None of its checks was due yet.`,
  );
  if (changedPaths.length === 0) {
    context.report(`${taskId} changed no files.`);
  }
  if (outsidePlan.length > 0) {
    context.report(
      `${taskId} changed files outside the plan: ${formatPaths(outsidePlan)}`,
    );
  }
}

/** Builds the message of a task: the whole plan, unless the child has it. */
function _buildTaskMessage(options: Readonly<TaskPosition>): string {
  const { session, taskIndex } = options;
  const { plan, getBuild } = session.context;
  const { draft } = plan;
  return session.hasPlan
    ? buildNextTaskMessage({ draft, taskIndex })
    : buildFirstTaskMessage({
        draft,
        taskIndex,
        earlierWork: findEarlierWork({ record: getBuild().record, taskIndex }),
      });
}

/** Runs the model on one task, which must pass the checks that are due. */
async function _runTask(options: Readonly<TaskPosition>): Promise<void> {
  const { session, taskIndex } = options;
  const { context, conversation } = session;
  const { task, gating, measured } = _planTask(options);
  context.report(`${task.id}: ${escapeForDisplay(task.action)}`);
  const result = await runStep({
    context,
    conversation,
    label: buildStageLabel({ kind: "task", taskIndex }),
    kind: "model",
    checks: gating,
    message: _buildTaskMessage(options),
  });
  session.hasPlan = true;
  const { outcome, rows } = result.step;
  reportRows({ context, rows });
  if (outcome !== "verified" && outcome !== "omitted") {
    await stopAfterStep({ context, conversation, result });
  }
  const savedTask = await _saveTask({
    session,
    taskIndex,
    progress: {
      status: measured.length === 0 ? "done" : "built",
      isVerified: outcome === "verified",
    },
  });
  _reportTask({ context, task: savedTask });
}

/** Records the checks that a later task still has to make pass. */
async function _measureTask(options: Readonly<TaskPosition>): Promise<void> {
  const { session, taskIndex } = options;
  const { task, measured } = _planTask(options);
  session.context.report(`Measuring the checks that ${task.id} prepares...`);
  const { step } = await _measure({
    session,
    label: buildStageLabel({ kind: "measure-task", taskIndex }),
    checks: measured,
  });
  await _saveTask({
    session,
    taskIndex,
    progress: { status: "done", measuredRows: step.rows },
  });
}

/** Checks whether every check ended, but the output of one was lost. */
function _hasLostOutput(result: Readonly<StepResult>): boolean {
  return (
    result.evidence?.isComplete === false &&
    result.step.rows.every((row) => {
      return row.exitCode !== undefined;
    })
  );
}

/** Stops the build if a check that must pass did not. */
async function _assertRequiredChecksPassed(
  options: Readonly<{
    session: BuildSession;
    result: StepResult;
    mustPassIds: readonly string[];
  }>,
): Promise<void> {
  const { session, result, mustPassIds } = options;
  const { context, conversation } = session;
  const failingIds = mustPassIds.filter((id) => {
    return !result.step.rows.some((row) => {
      return row.id === id && row.exitCode === 0;
    });
  });
  if (failingIds.length > 0) {
    await stopAfterStep({
      context,
      conversation,
      result,
      failingIds,
      reason: [
        `Checks that must pass do not: ${failingIds.join(", ")}.`,
        ...(result.reason === undefined ? [] : [result.reason]),
      ].join(" "),
    });
  }
}

/**
 * Runs every declared check on the result of all tasks, or once more at the
 * end, and stops the build if one fails that must pass.
 */
async function _runFullRun(
  options: Readonly<{ session: BuildSession; kind: FullRunKind }>,
): Promise<void> {
  const { session, kind } = options;
  const { context, conversation } = session;
  const { record } = context.getBuild();
  const rowsField = kind === "final-run" ? "finalRows" : "postTaskRows";
  // Fixes come after the post-task run, so they add no checks to it.
  const { checks, mustPassIds } = planFinalChecks(
    kind === "final-run" ? record : { ...record, rounds: [] },
  );
  context.report(_FULL_RUN_NOTICES[kind]);
  const result = await _measure({
    session,
    label: buildStageLabel({ kind }),
    checks,
  });
  if (_hasLostOutput(result)) {
    await stopAfterStep({
      context,
      conversation,
      result,
      reason: "The output of a check was lost, so this run does not count.",
    });
  }
  await context.save((currentRecord) => {
    return {
      ...currentRecord,
      [rowsField]: result.step.rows,
      isRerunDue: _hasEveryResult({ checks, result })
        ? false
        : currentRecord.isRerunDue,
    };
  });
  await _assertRequiredChecksPassed({ session, result, mustPassIds });
}

/** Runs one stage in the build child, or throws if the build must stop. */
export async function runTaskStage(
  options: Readonly<{ session: BuildSession; stage: Readonly<TaskStage> }>,
): Promise<void> {
  const { session, stage } = options;
  switch (stage.kind) {
    case "start":
      return _runStart(session);
    case "rerun":
      return _runRerun(session);
    case "task":
      return _runTask({ session, taskIndex: stage.taskIndex });
    case "measure-task":
      return _measureTask({ session, taskIndex: stage.taskIndex });
    case "post-task-run":
    case "final-run":
      return _runFullRun({ session, kind: stage.kind });
  }
}
