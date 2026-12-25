import type {
  BuildRecord,
  CheckRow,
  RoundRecord,
} from "../records/delivery.types.ts";
import { buildStageLabel } from "./buildStageLabel.ts";
import { decideAfterRound } from "./reviewLoopHelpers.ts";
import type { Stage } from "./schedule.types.ts";
import { planFinalChecks } from "./scheduleHelpers.ts";

/** Labels of the steps that measure every declared check. */
const _FULL_RUN_LABELS: ReadonlySet<string> = new Set(
  (["start", "rerun", "post-task-run", "final-run"] as const).map((kind) => {
    return buildStageLabel({ kind });
  }),
);

/** Stages that measure every declared check themselves, or run nothing. */
const _STAGES_WITHOUT_RERUN: ReadonlySet<Stage["kind"]> = new Set([
  "start",
  "post-task-run",
  "final-run",
  "handoff",
] as const);

/**
 * Checks whether the last accepted changes still need a run of every check.
 *
 * The record shows it by itself, so an interruption between the acceptance and
 * the run cannot lose it. A plan without checks has nothing to run.
 */
function _isRerunDue(build: Readonly<BuildRecord>): boolean {
  const lastEdit = build.handEdits.at(-1);
  if (lastEdit === undefined || build.checks.length === 0) {
    return false;
  }
  return !build.steps.some((step) => {
    return (
      _FULL_RUN_LABELS.has(step.label) &&
      step.outcome === "measured" &&
      step.startedAt >= lastEdit.acceptedAt
    );
  });
}

/** Checks whether the starting run has an exit code for every check. */
function _isStartRunFinished(build: Readonly<BuildRecord>): boolean {
  const { checks, startRows } = build;
  return (
    startRows !== undefined &&
    checks.every((check) => {
      return startRows.some((row) => {
        return row.id === check.id && row.exitCode !== undefined;
      });
    })
  );
}

/** Checks whether a full run was saved and every required check exited 0. */
function _isFullRunFinished(
  options: Readonly<{
    build: Readonly<BuildRecord>;
    rows: readonly CheckRow[] | undefined;
  }>,
): boolean {
  const { build, rows } = options;
  return (
    rows !== undefined &&
    planFinalChecks(build).mustPassIds.every((id) => {
      return rows.some((row) => {
        return row.id === id && row.exitCode === 0;
      });
    })
  );
}

/** Finds the first unfinished task, or its missing measurement. */
function _findTaskStage(build: Readonly<BuildRecord>): Stage | undefined {
  const taskIndex = build.tasks.findIndex((task) => {
    return task.status !== "done";
  });
  if (taskIndex === -1) {
    return undefined;
  }
  return build.tasks[taskIndex]?.status === "built"
    ? { kind: "measure-task", taskIndex }
    : { kind: "task", taskIndex };
}

/** Finds the first unsettled finding, which only an open round can have. */
function _findFindingStage(round: Readonly<RoundRecord>): Stage | undefined {
  const proposed = round.findings.find((finding) => {
    return finding.status === "proposed";
  });
  if (proposed !== undefined) {
    return { kind: "reproduce", round: round.round, findingId: proposed.id };
  }
  const reproduced = round.findings.find((finding) => {
    return finding.status === "reproduced";
  });
  return reproduced === undefined
    ? undefined
    : { kind: "fix", round: round.round, findingId: reproduced.id };
}

/** Finds the review work that is left, if any. */
function _findReviewStage(build: Readonly<BuildRecord>): Stage | undefined {
  const latestRound = build.rounds.at(-1);
  if (latestRound === undefined) {
    return { kind: "review", round: 1 };
  }
  const findingStage = _findFindingStage(latestRound);
  if (findingStage !== undefined) {
    return findingStage;
  }
  const decision = decideAfterRound(build);
  return decision.kind === "review" ? decision : undefined;
}

/** Finds the first unfinished stage of an open build without a pending undo. */
function _findUnfinishedStage(build: Readonly<BuildRecord>): Stage {
  if (!_isStartRunFinished(build)) {
    return { kind: "start" };
  }
  const taskStage = _findTaskStage(build);
  if (taskStage !== undefined) {
    return taskStage;
  }
  // The post-task run came before every fix, so it owes nothing to them.
  const isPostTaskRunFinished = _isFullRunFinished({
    build: { ...build, rounds: [] },
    rows: build.postTaskRows,
  });
  if (!isPostTaskRunFinished) {
    return { kind: "post-task-run" };
  }
  const reviewStage = _findReviewStage(build);
  if (reviewStage !== undefined) {
    return reviewStage;
  }
  return _isFullRunFinished({ build, rows: build.finalRows })
    ? { kind: "handoff" }
    : { kind: "final-run" };
}

/**
 * Finds the first piece of work that a build has not finished.
 *
 * It reads only what was saved, so a build resumes at the stage a crash or a
 * stop interrupted. A full run counts as finished only when its required checks
 * passed, so a resume cannot skip a failed one. After accepted changes, every
 * check runs again before anything that needs the model. A published or closed
 * build is `done`, whatever else its record holds.
 */
export function findNextStage(build: Readonly<BuildRecord>): Stage {
  if (build.state === "published" || build.state === "closed") {
    return { kind: "done" };
  }
  if (build.pendingUndo !== undefined) {
    return { kind: "undo", findingId: build.pendingUndo.findingId };
  }
  const stage = _findUnfinishedStage(build);
  return !_STAGES_WITHOUT_RERUN.has(stage.kind) && _isRerunDue(build)
    ? { kind: "rerun" }
    : stage;
}
