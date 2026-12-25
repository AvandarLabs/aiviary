import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import type {
  FindingRecord,
  RoundRecord,
  StepRecord,
  TreeState,
} from "../records/delivery.types.ts";
import {
  createRoundWithFinding,
  createSettledFinding,
  reportFinding,
} from "../review/settleFinding.ts";
import { BuildStopError } from "../runStep/buildStopError.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import { undoFix } from "../undo/undoFix.ts";
import { toReason } from "./buildStopHelpers.ts";

/** A fix that did not prove itself. Its child must have exited. */
export type RejectedFix = {
  context: DeliveryContext;
  round: RoundRecord;
  finding: FindingRecord;
  /** The step of the fix, whose snapshot has the files from before it. */
  step: Readonly<StepRecord>;
  /** The files as the build knew them before the fix. */
  before: TreeState;
  reason: string;
  /** Set if no other fix may start, for example without guard budget. */
  loopEndReason?: string;
};

/** Reads what the fix left, or stops the build without an undo. */
async function _captureAfterFix(
  options: Readonly<RejectedFix>,
): Promise<TreeState> {
  const { context, step, before } = options;
  const createStop = (reason: string, cause?: unknown): BuildStopError => {
    return new BuildStopError({
      stop: {
        stage: step.label,
        reason,
        fix: buildResumeFix(context.getBuild().record),
        failingIds: [],
      },
      guardRunId: step.guardRunId,
      cause,
    });
  };
  const after = await captureTreeState({
    scope: context.scope,
    retained: before,
  }).catch((error: unknown) => {
    throw createStop(
      `Magpie did not undo the rejected fix, because it could not read the files. ${toReason(error)}`,
      error,
    );
  });
  const didChange = diffTreeStates({ before, after }).length > 0;
  if (didChange && step.guardRunId === undefined) {
    throw createStop(
      "Magpie cannot undo the rejected fix, because it has no snapshot from before it.",
    );
  }
  return after;
}

/**
 * Creates the round after a rejected fix.
 *
 * If the loop ends here, the findings that nobody tried are open problems too.
 */
function _createRoundAfterReject(options: Readonly<RejectedFix>): RoundRecord {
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
  await context.save((current) => {
    return {
      ...current,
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
 * Marks the finding of a rejected fix as open and puts its files back.
 *
 * The undo is saved before it changes a file, together with what became of the
 * findings, so a resume only has to finish it. A signal does not cut it short.
 */
export async function undoRejectedFix(
  options: Readonly<RejectedFix>,
): Promise<void> {
  const { context, round, finding, step, before } = options;
  const after = await _captureAfterFix(options);
  const { guardRunId } = step;
  const hasChanges = diffTreeStates({ before, after }).length > 0;
  const settledRound = _createRoundAfterReject(options);
  await context.save((record) => {
    return {
      ...record,
      savedTree: after,
      isTreeSaved: true,
      rounds: record.rounds.map((candidate) => {
        return candidate.round === round.round ? settledRound : candidate;
      }),
      pendingUndo:
        hasChanges && guardRunId !== undefined
          ? { findingId: finding.id, guardRunId, before, after }
          : undefined,
    };
  });
  if (hasChanges) {
    await finishPendingUndo(context);
  } else {
    context.report(
      `The fix of ${finding.id} was rejected. It left no changes.`,
    );
  }
  settledRound.findings
    .filter((candidate, index) => {
      return candidate.status !== round.findings[index]?.status;
    })
    .forEach((candidate) => {
      reportFinding(context, candidate);
    });
}
