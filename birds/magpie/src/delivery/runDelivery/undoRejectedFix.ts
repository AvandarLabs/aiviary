import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import type {
  BuildRecord,
  FindingRecord,
  RoundRecord,
} from "../records/delivery.types.ts";
import {
  createRoundWithFinding,
  createSettledFinding,
  reportFinding,
} from "../review/settleFinding.ts";
import { BuildStopError } from "../runStep/buildStopError.ts";
import type {
  DeliveryContext,
  FinishedStep,
} from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { diffTreeStates } from "../treeState/treeStateHelpers.ts";
import { undoFix } from "../undo/undoFix.ts";

/** A fix that did not prove itself. Its child must have exited. */
type RejectedFix = {
  finding: FindingRecord;
  reason: string;
  /** Set if no other fix may start, for example without guard budget. */
  loopEndReason?: string;
};

/**
 * Creates the round after a rejected fix.
 *
 * If the loop ends here, the findings that nobody tried are open problems too.
 */
function _createRoundAfterReject(
  options: Readonly<RejectedFix & { round: RoundRecord }>,
): RoundRecord {
  const { round, finding, reason, loopEndReason } = options;
  const rejectedRound = createRoundWithFinding({
    round,
    finding: createSettledFinding({ finding, status: "open", reason }),
  });
  if (loopEndReason === undefined) {
    return rejectedRound;
  }
  return {
    ...rejectedRound,
    status: "ended",
    endReason: loopEndReason,
    findings: rejectedRound.findings.map((candidate) => {
      return candidate.status === "reproduced"
        ? createSettledFinding({
            finding: candidate,
            status: "open",
            reason: `No fix was tried. ${loopEndReason}`,
          })
        : candidate;
    }),
  };
}

/**
 * Finishes the undo that the record names, if there is one.
 *
 * It can be repeated after an interruption. If it fails, it changes nothing
 * more and throws a stop with the steps that a person has to do.
 */
export async function finishPendingUndo(
  context: DeliveryContext,
): Promise<void> {
  const { record } = context.getBuild();
  const { buildId, pendingUndo } = record;
  if (pendingUndo === undefined) {
    return;
  }
  const { findingId, guardRunId, before } = pendingUndo;
  context.report(`Undoing the fix of ${findingId}...`);
  const result = await undoFix({
    scope: context.scope,
    buildId,
    pending: pendingUndo,
  });
  if (!result.ok) {
    throw new BuildStopError({
      stop: {
        stage: buildStageLabel({ kind: "undo", findingId }),
        reason: `Magpie could not undo the fix of ${findingId}. ${result.reason}`,
        fix: [...result.manualSteps, buildResumeFix(record)].join("\n"),
        failingIds: [],
      },
      guardRunId,
    });
  }
  await context.save((currentRecord) => {
    return {
      ...currentRecord,
      pendingUndo: undefined,
      savedTree: before,
      isTreeSaved: true,
    };
  });
  context.report(
    `The fix of ${findingId} was undone. Its version of the files is in ${escapeForDisplay(result.copiesDirectory)}.`,
  );
}

/**
 * Marks the finding of a rejected fix as open and plans to put its files back.
 *
 * All of it belongs into the save of the step itself, together with the end of
 * the review, so that a crash loses none of it. Without a snapshot there is
 * nothing to undo from. The finding then stays, and the older files are kept as
 * the saved ones, so that a resume lists the difference.
 */
export function createRecordAfterReject(
  options: Readonly<RejectedFix & { finishedStep: Readonly<FinishedStep> }>,
): BuildRecord {
  const { finding, finishedStep } = options;
  const { record, result, before, after } = finishedStep;
  const { guardRunId } = result.step;
  const hasChanges = diffTreeStates({ before, after }).length > 0;
  if (hasChanges && guardRunId === undefined) {
    return { ...record, savedTree: before, isTreeSaved: false };
  }
  return {
    ...record,
    rounds: record.rounds.map((round, index) => {
      return index === record.rounds.length - 1
        ? _createRoundAfterReject({ ...options, round })
        : round;
    }),
    pendingUndo:
      hasChanges && guardRunId !== undefined
        ? { findingId: finding.id, guardRunId, before, after }
        : undefined,
  };
}

/**
 * Puts the files of a rejected fix back and prints what became of the findings.
 *
 * The record already says all of this, so a resume only has to finish the undo.
 * A signal does not cut it short.
 */
export async function undoRejectedFix(
  options: Readonly<{
    context: DeliveryContext;
    /** The round as it was before the fix. */
    round: RoundRecord;
    finding: FindingRecord;
  }>,
): Promise<void> {
  const { context, round, finding } = options;
  const { pendingUndo, rounds } = context.getBuild().record;
  if (pendingUndo === undefined) {
    context.report(
      `The fix of ${finding.id} was rejected. It left no changes.`,
    );
  } else {
    await finishPendingUndo(context);
  }
  const settledFindings = rounds.at(-1)?.findings ?? [];
  settledFindings
    .filter((candidate, index) => {
      return candidate.status !== round.findings[index]?.status;
    })
    .forEach((candidate) => {
      reportFinding({ context, finding: candidate });
    });
}
