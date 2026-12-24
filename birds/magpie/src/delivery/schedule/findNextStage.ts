import type {
  BuildRecord,
  CheckRow,
  RoundRecord,
} from "../records/delivery.types.ts";
import { decideAfterRound } from "./reviewLoopHelpers.ts";
import type { Stage } from "./schedule.types.ts";
import { planFinalChecks } from "./scheduleHelpers.ts";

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

/** Finds the first finding of an open round that is not settled yet. */
function _findFindingStage(round: Readonly<RoundRecord>): Stage | undefined {
  if (round.status !== "open") {
    return undefined;
  }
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

/**
 * Finds the first piece of work that a build has not finished.
 *
 * It reads only what was saved, so a build resumes at the stage a crash or a
 * stop interrupted. A full run counts as finished only when its required checks
 * passed, so a resume cannot skip a failed one. A published or closed build is
 * `done`, whatever else its record holds.
 */
export function findNextStage(build: Readonly<BuildRecord>): Stage {
  if (build.state === "published" || build.state === "closed") {
    return { kind: "done" };
  }
  if (build.pendingUndo !== undefined) {
    return { kind: "undo", findingId: build.pendingUndo.findingId };
  }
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
