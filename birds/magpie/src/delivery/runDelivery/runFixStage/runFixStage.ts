import type { StopReason } from "../../../guards/bindGuards/bindGuards.types.ts";
import { escapeForDisplay } from "../../../guards/safety/safetyConfirmHelpers.ts";
import { readReproductionOutput } from "../../evidence/readReproductionOutput.ts";
import { findAcceptedChanges } from "../../messages/earlierWorkHelpers/earlierWorkHelpers.ts";
import { buildFixMessage } from "../../messages/fixMessageHelpers/fixMessageHelpers.ts";
import type {
  BuildRecord,
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import { formatCheckRow } from "../../report/reportFormatHelpers.ts";
import { settleFinding } from "../../review/settleFinding.ts";
import { runStep } from "../../runStep/runStep.ts";
import type {
  DeliveryContext,
  FinishedStep,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { buildStageLabel } from "../../schedule/buildStageLabel.ts";
import { LOOP_END_REASONS } from "../../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import { planChecksForFix } from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import { closeConversation, stopAfterStep } from "../buildStopHelpers.ts";
import { openStageConversation } from "../openStageConversation.ts";
import { reportRows } from "../runTaskStage/runTaskStage.ts";
import {
  createRecordAfterReject,
  undoRejectedFix,
} from "../undoRejectedFix.ts";

type FixOptions = {
  context: DeliveryContext;
  round: RoundRecord;
  finding: FindingRecord;
};

/** Guard stops that used up a budget, so that no other fix may start. */
const _BUDGET_STOPS: ReadonlySet<StopReason> = new Set([
  "wall-time",
  "turn-limit",
  "unchanged-turns",
] as const);

/** Names the step that fixes a finding. */
function _buildLabel(options: Readonly<FixOptions>): string {
  const { round, finding } = options;
  return buildStageLabel({
    kind: "fix",
    round: round.round,
    findingId: finding.id,
  });
}

/** Builds the message with the finding, its output, and its criterion. */
async function _buildMessage(options: Readonly<FixOptions>): Promise<string> {
  const { context, round, finding } = options;
  const { criteria } = context.plan.draft.spec;
  return buildFixMessage({
    finding,
    criterion: criteria.find((criterion) => {
      return criterion.id === finding.criterionId;
    }),
    output: await readReproductionOutput({
      context,
      round: round.round,
      finding,
    }),
    acceptedChanges: findAcceptedChanges(context.getBuild().record),
  });
}

/**
 * Checks whether a fix ended without anyone judging it.
 *
 * That is a lost or interrupted run, unlike one that a guard ended. Its files
 * stay as partial work, and a resume tries the fix again.
 */
function _wasCutOff(
  options: Readonly<{ context: DeliveryContext; result: StepResult }>,
): boolean {
  const { context, result } = options;
  const { outcome } = result.step;
  return outcome === "stopped"
    ? result.guardStop === undefined
    : outcome === "unverified" && context.signal.aborted;
}

/** Says why a fix does not count, with the checks that did not pass. */
function _describeRejection(result: Readonly<StepResult>): string {
  const { step, evidence, reason, guardStop } = result;
  const results = evidence?.results ?? [];
  // Without a pass after the model's work, the rows are from before the fix.
  const hasFinalPass = results.some((row) => {
    return row.phase === "completion";
  });
  const failedRows = step.rows.filter((row) => {
    return hasFinalPass && row.exitCode !== 0;
  });
  const lostIds = results.flatMap((row) => {
    const isLost = row.exitCode === 0 && row.spill.status === "lost";
    return hasFinalPass && isLost ? [row.id] : [];
  });
  const didChecksChangeFiles = hasFinalPass && evidence?.isTreeStable === false;
  const parts = [
    ...(guardStop === undefined
      ? []
      : [`The fix was stopped. ${reason ?? ""}`]),
    ...(failedRows.length === 0
      ? []
      : [
          `These checks did not pass after the fix: ${failedRows
            .map((row) => {
              return `${row.id} (${formatCheckRow(row)})`;
            })
            .join(", ")}.`,
        ]),
    ...(lostIds.length === 0
      ? []
      : [
          `These checks passed after the fix, but their output was lost, so they do not count: ${lostIds.join(", ")}.`,
        ]),
    ...(didChecksChangeFiles
      ? ["Files changed while its checks ran, so their results do not count."]
      : []),
  ];
  return parts.length === 0
    ? `The fix could not be checked. ${reason ?? `It ended as ${step.outcome}.`}`
    : parts.join(" ");
}

/**
 * Says that an undo of this fix keeps the files of an earlier try.
 *
 * Nobody judged that try, because it was interrupted. Its files were there
 * before the rejected one started.
 */
function _describeEarlierTry(
  options: Readonly<{ record: BuildRecord; step: StepResult["step"] }>,
): string {
  const { record, step } = options;
  const hasEarlierFiles = record.steps.some((candidate) => {
    return (
      candidate.label === step.label &&
      candidate.stepNumber !== step.stepNumber &&
      candidate.changes.length > 0
    );
  });
  return hasEarlierFiles
    ? " The undo does not cover the changes of an earlier, interrupted try at this fix."
    : "";
}

/** Adds the rejection of a fix to its record, unless nobody judged the fix. */
function _judgeFix(
  options: Readonly<FixOptions & { finishedStep: Readonly<FinishedStep> }>,
): BuildRecord {
  const { context, finding, finishedStep } = options;
  const { record, result } = finishedStep;
  const { step, guardStop } = result;
  if (
    step.outcome === "verified" ||
    step.outcome === "not-reproduced" ||
    _wasCutOff({ context, result })
  ) {
    return record;
  }
  const isBudgetStop = guardStop !== undefined && _BUDGET_STOPS.has(guardStop);
  return createRecordAfterReject({
    finding,
    finishedStep,
    reason: `${_describeRejection(result)}${_describeEarlierTry({ record, step })}`,
    loopEndReason: isBudgetStop ? LOOP_END_REASONS.guardBudget : undefined,
  });
}

/** Checks whether the record already says that this fix was rejected. */
function _isRejected(options: Readonly<FixOptions>): boolean {
  const { context, finding } = options;
  const round = context.getBuild().record.rounds.at(-1);
  return (
    round?.findings.some((candidate) => {
      return candidate.id === finding.id && candidate.status === "open";
    }) === true
  );
}

/**
 * Runs the model on one finding in a child of its own.
 *
 * A fix that nobody judged, or that cannot be undone, stops the build.
 */
async function _runFixStep(options: Readonly<FixOptions>): Promise<StepResult> {
  const { context, finding } = options;
  const message = await _buildMessage(options);
  const conversation = await openStageConversation(context);
  try {
    const result = await runStep({
      context,
      conversation,
      label: _buildLabel(options),
      kind: "model",
      ...planChecksForFix({ finding, build: context.getBuild().record }),
      message,
      completeRecord: (finishedStep) => {
        return _judgeFix({ ...options, finishedStep });
      },
    });
    reportRows({ context, rows: result.step.rows });
    const { outcome } = result.step;
    if (
      outcome === "verified" ||
      outcome === "not-reproduced" ||
      _isRejected(options)
    ) {
      return result;
    }
    const reason = _wasCutOff({ context, result })
      ? undefined
      : "Magpie cannot undo the rejected fix, because it has no snapshot from before it.";
    return await stopAfterStep({ context, conversation, result, reason });
  } finally {
    await closeConversation(conversation);
  }
}

/**
 * Says why a finding is not fixed although its command passes now.
 *
 * Something in this build can have repaired it: an interrupted fix, another
 * kept fix, or a change that a person accepted. Those files stay.
 */
function _describeNotReproduced(
  options: Readonly<FixOptions & { result: Readonly<StepResult> }>,
): string {
  const { context, result } = options;
  const { steps, rounds, handEdits } = context.getBuild().record;
  const label = _buildLabel(options);
  const numAttempts = steps.filter((step) => {
    return step.label === label;
  }).length;
  const hasKeptFix = rounds.some((round) => {
    return round.findings.some((finding) => {
      return finding.status === "fixed";
    });
  });
  const reason = result.reason ?? "Its command does not fail any more.";
  return numAttempts > 1 || hasKeptFix || handEdits.length > 0
    ? `${reason} An earlier change in this build may have repaired it. That change is kept.`
    : reason;
}

/**
 * Checks whether the last step already fixed this finding.
 *
 * It did if the build ended between saving the step and saving the finding.
 */
function _isAlreadyFixed(options: Readonly<FixOptions>): boolean {
  const lastStep = options.context.getBuild().record.steps.at(-1);
  return (
    lastStep?.label === _buildLabel(options) && lastStep.outcome === "verified"
  );
}

/** Marks a finding as fixed and leaves the files as they are. */
async function _keepFix(options: Readonly<FixOptions>): Promise<void> {
  const { context, finding } = options;
  context.report(`The fix of ${finding.id} was kept, because its checks pass.`);
  await settleFinding({ ...options, status: "fixed" });
}

/**
 * Fixes one reproduced finding, and keeps the result only if it is verified.
 *
 * Any other judged result is undone and leaves the finding `open`. A finding
 * whose command passes before the model starts is `unverified`, and nothing
 * changes. An interruption, a lost child, or a Git change stops the build
 * without an undo.
 */
export async function runFixStage(
  options: Readonly<FixOptions>,
): Promise<void> {
  const { context, finding } = options;
  if (_isAlreadyFixed(options)) {
    return _keepFix(options);
  }
  context.report(`Fixing ${finding.id}: ${escapeForDisplay(finding.title)}`);
  const result = await _runFixStep(options);
  const { outcome } = result.step;
  if (outcome === "verified") {
    return _keepFix(options);
  }
  if (outcome === "not-reproduced") {
    await settleFinding({
      ...options,
      status: "unverified",
      reason: _describeNotReproduced({ ...options, result }),
    });
    return;
  }
  await undoRejectedFix(options);
}
