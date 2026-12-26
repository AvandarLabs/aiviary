import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { formatOffer } from "../handoff/handoffFormatHelpers.ts";
import type {
  BuildRecord,
  CheckRow,
  FindingRecord,
  HandEdit,
  StopRecord,
  TaskRecord,
} from "../records/delivery.types.ts";
import type { CriterionStatus } from "../schedule/schedule.types.ts";
import { diffTreeStates } from "../treeState/treeStateHelpers.ts";
import type {
  DeliveryResult,
  ReportedCheck,
  ReportedRound,
} from "./report.types.ts";
import { getGuardRunDirectory } from "./reportHelpers.ts";

const _MAX_LISTED_PATHS = 20;

/** Lists paths for a terminal, at most 20 of them. */
export function formatPaths(paths: readonly string[]): string {
  const listedPaths = paths.slice(0, _MAX_LISTED_PATHS).map(escapeForDisplay);
  const numHidden = paths.length - listedPaths.length;
  return numHidden === 0
    ? listedPaths.join(", ")
    : `${listedPaths.join(", ")}, and ${numHidden} more`;
}

/** Says how a check ended: its exit code, or why it has none. */
export function formatCheckRow(row: Readonly<CheckRow>): string {
  return row.exitCode === undefined
    ? `no result (${row.failureKind ?? "unknown"})`
    : `exit ${row.exitCode}`;
}

/** Says in a few words how far a task got and what its checks proved. */
function _formatTaskStatus(task: Readonly<TaskRecord>): string {
  if (task.status === "pending") {
    return "not finished";
  }
  const verdict = task.isVerified ? "checks passed" : "no checks were due";
  return `${task.status}, ${verdict}`;
}

/** Formats one task with its files and the checks it only measured. */
function _formatTask(task: Readonly<TaskRecord>): string[] {
  const { changedPaths, outsidePlan, measuredRows } = task;
  const isIdle = task.status !== "pending" && changedPaths.length === 0;
  return [
    `  ${task.taskId}: ${_formatTaskStatus(task)}${isIdle ? ", no files changed" : ""}`,
    ...(changedPaths.length === 0
      ? []
      : [`    Files: ${formatPaths(changedPaths)}`]),
    ...(outsidePlan.length === 0
      ? []
      : [`    Outside the plan: ${formatPaths(outsidePlan)}`]),
    ...measuredRows.map((row) => {
      return `    ${row.id}: ${formatCheckRow(row)}, not due yet`;
    }),
  ];
}

/** Formats one criterion with each manual step that a person must still do. */
function _formatCriterion(criterion: Readonly<CriterionStatus>): string[] {
  const { criterionId, isVerified, statement, links } = criterion;
  return [
    `  ${criterionId}: ${isVerified ? "verified" : "not verified"}: ${escapeForDisplay(statement)}`,
    ...links.flatMap((link) => {
      return "manual" in link
        ? [
            `    To check by hand: ${escapeForDisplay(link.manual.steps)} Expected: ${escapeForDisplay(link.manual.expected)}`,
          ]
        : [];
    }),
  ];
}

/** Formats one check with the results that are known. */
function _formatCheck(check: Readonly<ReportedCheck>): string {
  const { start, final } = check;
  const results = [
    ...(start === undefined ? [] : [`${formatCheckRow(start)} at the start`]),
    ...(final === undefined ? [] : [`${formatCheckRow(final)} at the end`]),
  ];
  return `  ${check.id}: ${results.length === 0 ? "no full run yet" : results.join(", ")}`;
}

/**
 * Formats one review finding, with the reason if it could not be shown.
 *
 * The reviewer wrote the title and path. The reason was escaped when it was
 * saved.
 */
export function formatFinding(finding: Readonly<FindingRecord>): string[] {
  const { id, status, title, path, line, reason } = finding;
  return [
    `  ${id}: ${status}: ${escapeForDisplay(title)} (${escapeForDisplay(path)}:${line})`,
    ...(reason === undefined ? [] : [`    Reason: ${reason}`]),
  ];
}

/** Formats one review round, with the reason if the review ended in it. */
function _formatRound(round: Readonly<ReportedRound>): string {
  const { round: roundNumber, status, endReason } = round;
  return `  Round ${roundNumber}: ${status}${endReason === undefined ? "" : `. ${endReason}`}`;
}

/** Formats the changes that a person accepted on one resume. */
function _formatHandEdit(edit: Readonly<HandEdit>): string {
  const paths = edit.changes.map((change) => {
    return change.path;
  });
  const source =
    edit.source === "hand" ? "Edited by hand" : "From an unknown source";
  return `  ${source}: ${formatPaths(paths)}`;
}

/** Names the checks that stopped a build, if any did. */
function _formatFailingIds(stop: Readonly<StopRecord>): string[] {
  return stop.failingIds.length === 0
    ? []
    : [`  Failing checks: ${stop.failingIds.join(", ")}`];
}

/** Lists what a person has to do, unless it is only to resume the build. */
function _formatFix(
  options: Readonly<{ stop: Readonly<StopRecord>; buildId: string }>,
): string[] {
  const { stop, buildId } = options;
  return stop.fix === buildResumeFix({ buildId })
    ? []
    : stop.fix.split("\n").map((line) => {
        return `  ${line}`;
      });
}

/** Formats a titled list, or nothing for an empty one. */
function _formatSection(
  options: Readonly<{ title: string; lines: readonly string[] }>,
): string[] {
  const { title, lines } = options;
  return lines.length === 0 ? [] : [title, ...lines];
}

/** Formats the pull request of a ready build, or why it has none. */
function _formatResultOffer(result: Readonly<DeliveryResult>): string[] {
  const { offer, handoff, handoffSha256: sha256 } = result;
  if (offer === undefined) {
    return [];
  }
  return formatOffer({
    offer,
    savedHandoff:
      handoff === undefined || sha256 === undefined
        ? undefined
        : { handoff, sha256 },
  });
}

/** Formats the address of the pull request, if there is one. */
function _formatPullRequest(pullRequestUrl: string | undefined): string[] {
  return pullRequestUrl === undefined
    ? []
    : [`Pull request: ${escapeForDisplay(pullRequestUrl)}`];
}

/** Formats where and why a build stopped, if it did. */
function _formatStop(
  options: Readonly<{ stop: StopRecord | undefined; buildId: string }>,
): string[] {
  const { stop, buildId } = options;
  return stop === undefined
    ? []
    : [
        `Stopped at ${stop.stage}: ${stop.reason}`,
        ..._formatFailingIds(stop),
        ..._formatFix({ stop, buildId }),
      ];
}

/**
 * Formats a build's report for a terminal.
 *
 * Saved text is escaped here, except the stop, the finding reasons and the
 * reasons that a review ended, which are printed as saved.
 */
export function formatReportForTerminal(
  result: Readonly<DeliveryResult>,
): string {
  const { buildId, state, report, nextCommand } = result;
  const { goal, tasks, criteria, checks, findings, handEdits } = report;
  const { reviewRounds, stop, directories, pullRequestUrl } = report;
  const lines = [
    `Build ${buildId} is ${state}.`,
    ..._formatPullRequest(pullRequestUrl),
    `Goal: ${escapeForDisplay(goal)}`,
    ..._formatSection({ title: "Tasks:", lines: tasks.flatMap(_formatTask) }),
    ..._formatSection({
      title: "Criteria:",
      lines: criteria.flatMap(_formatCriterion),
    }),
    ..._formatSection({ title: "Checks:", lines: checks.map(_formatCheck) }),
    ..._formatSection({
      title: "Review:",
      lines: reviewRounds.map(_formatRound),
    }),
    ..._formatSection({
      title: "Findings:",
      lines: findings.flatMap(formatFinding),
    }),
    ..._formatSection({
      title: "Accepted changes:",
      lines: handEdits.map(_formatHandEdit),
    }),
    ..._formatStop({ stop, buildId }),
    ..._formatSection({
      title: "Private records:",
      lines: directories.map((directory) => {
        return `  ${escapeForDisplay(directory)}`;
      }),
    }),
    ..._formatResultOffer(result),
    ...(result.publication === undefined
      ? []
      : [
          "Publishing it started before, but did not finish. The next command goes on from there.",
        ]),
    ...(nextCommand === undefined ? [] : [`Continue with: ${nextCommand}`]),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Formats why a build stopped, with the evidence that a person needs next.
 *
 * It names only the snapshot of the step that stopped. Restoring the one of an
 * earlier step would throw away work that was already verified.
 */
export function formatStopForTerminal(
  options: Readonly<{
    birdHome: string;
    record: Readonly<BuildRecord>;
    stop: Readonly<StopRecord>;
    /** Run of the step that stopped, if it took a snapshot. */
    guardRunId?: string;
  }>,
): string {
  const { birdHome, record, stop, guardRunId } = options;
  const { buildId, startTree, savedTree } = record;
  const changedPaths =
    startTree === undefined || savedTree === undefined
      ? []
      : diffTreeStates({ before: startTree, after: savedTree }).map(
          (change) => {
            return change.path;
          },
        );
  const snapshotDirectory = getGuardRunDirectory({
    birdHome,
    step: { guardRunId },
  });
  return [
    `Build ${buildId} stopped at ${stop.stage}: ${stop.reason}`,
    ..._formatFailingIds(stop),
    ...(changedPaths.length === 0
      ? []
      : [
          `  Files changed since the build started: ${formatPaths(changedPaths)}`,
        ]),
    snapshotDirectory === undefined
      ? "  Snapshot: none is known for this stop."
      : `  Snapshot: ${escapeForDisplay(snapshotDirectory)}`,
  ].join("\n");
}
