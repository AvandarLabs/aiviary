import type {
  BuildRecord,
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import { MAX_REVIEW_ROUNDS } from "../../records/roundRecordSchemas.ts";
import type { RoundDecision } from "../schedule.types.ts";

/**
 * Why the review loop ended, in the words that a report shows.
 *
 * The record cannot show that a fix ran out of its guard budget, so the
 * controller saves `guardBudget` as that round's `endReason` itself.
 */
export const LOOP_END_REASONS = {
  incompleteReview: "The review ended without a usable answer.",
  guardBudget: "A fix ran out of its guard budget.",
  noFindings: "The review reported no findings.",
  repeatedFinding: "A finding repeated one that was already tried.",
  nothingReproduced: "None of the findings could be reproduced.",
  roundLimit: `All ${MAX_REVIEW_ROUNDS} review rounds were used.`,
  noKeptFix: "No fix from this round was kept.",
} as const;

/**
 * Checks whether a finding repeats one that was already tried.
 *
 * It does if the command is the same, or the path, excerpt and criterion are.
 * The line may differ, because a fix can move it.
 */
export function isRepeatedFinding(
  options: Readonly<{
    finding: Readonly<FindingRecord>;
    tried: ReadonlyArray<Readonly<FindingRecord>>;
  }>,
): boolean {
  const { finding, tried } = options;
  return tried.some((triedFinding) => {
    return (
      triedFinding.command === finding.command ||
      (triedFinding.path === finding.path &&
        triedFinding.excerpt === finding.excerpt &&
        triedFinding.criterionId === finding.criterionId)
    );
  });
}

/** Checks whether a finding's command really failed, fixed since or not. */
function _isReproduced(finding: Readonly<FindingRecord>): boolean {
  return finding.status !== "proposed" && finding.status !== "unverified";
}

/** Lists the findings of some rounds whose commands really failed. */
export function findTriedFindings(
  rounds: ReadonlyArray<Readonly<RoundRecord>>,
): FindingRecord[] {
  return rounds
    .flatMap((round) => {
      return round.findings;
    })
    .filter(_isReproduced);
}

/** Finds why the review loop ends after `round`, if it does. */
function _findLoopEndReason(
  options: Readonly<{
    round: Readonly<RoundRecord>;
    earlierRounds: ReadonlyArray<Readonly<RoundRecord>>;
  }>,
): string | undefined {
  const { round, earlierRounds } = options;
  if (round.endReason !== undefined) {
    return round.endReason;
  }
  if (round.status === "incomplete") {
    return LOOP_END_REASONS.incompleteReview;
  }
  if (round.findings.length === 0) {
    return LOOP_END_REASONS.noFindings;
  }
  const tried = findTriedFindings(earlierRounds);
  const hasRepeat = round.findings.some((finding) => {
    return isRepeatedFinding({ finding, tried });
  });
  if (hasRepeat) {
    return LOOP_END_REASONS.repeatedFinding;
  }
  if (!round.findings.some(_isReproduced)) {
    return LOOP_END_REASONS.nothingReproduced;
  }
  if (round.round === MAX_REVIEW_ROUNDS) {
    return LOOP_END_REASONS.roundLimit;
  }
  const hasKeptFix = round.findings.some((finding) => {
    return finding.status === "fixed";
  });
  return hasKeptFix ? undefined : LOOP_END_REASONS.noKeptFix;
}

/**
 * Decides what follows the latest review round once its findings are settled.
 *
 * A second round needs a kept fix from the first. Every other case goes to the
 * final run, with the reason the loop ended. A saved `endReason` is final, so
 * asking again after a resume gives the same answer.
 */
export function decideAfterRound(build: Readonly<BuildRecord>): RoundDecision {
  const latestRound = build.rounds.at(-1);
  if (latestRound === undefined) {
    throw new Error("No review round has been recorded.");
  }
  const reason = _findLoopEndReason({
    round: latestRound,
    earlierRounds: build.rounds.slice(0, -1),
  });
  return reason === undefined
    ? { kind: "review", round: 2 }
    : { kind: "final", reason };
}
