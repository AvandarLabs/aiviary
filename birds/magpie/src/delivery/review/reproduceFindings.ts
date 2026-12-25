import { sanitizeReasonText } from "../../guards/evidence/completion/completionHelpers.ts";
import type { BuildConversation } from "../conversation/buildConversation.types.ts";
import type { FindingRecord, RoundRecord } from "../records/delivery.types.ts";
import { formatFinding } from "../report/reportFormatHelpers.ts";
import {
  closeConversation,
  stopAfterStep,
} from "../runDelivery/buildStopHelpers.ts";
import { openStageConversation } from "../runDelivery/openStageConversation.ts";
import { runStep } from "../runStep/runStep.ts";
import type { DeliveryContext, StepResult } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import {
  findTriedFindings,
  isRepeatedFinding,
} from "../schedule/reviewLoopHelpers.ts";
import { createCheckFromFinding } from "../schedule/scheduleHelpers.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import { saveRound } from "./saveRound.ts";

type ReproduceOptions = { context: DeliveryContext; round: RoundRecord };

/** Exit codes from 1 to this one are an ordinary failure. */
const _MAX_FAILURE_EXIT_CODE = 125;

/** What a shell answers if it cannot run a command or cannot find it. */
const _NOT_RUN_EXIT_CODES: ReadonlySet<number> = new Set([126, 127]);

/** Lists the findings whose commands have not run yet. */
function _listProposed(round: Readonly<RoundRecord>): FindingRecord[] {
  return round.findings.filter((finding) => {
    return finding.status === "proposed";
  });
}

/** Says why a command's result does not show the problem, if it does not. */
function _findDoubt(result: Readonly<StepResult>): string | undefined {
  const { evidence, reason } = result;
  const exitCode = evidence?.rows[0]?.exitCode;
  if (evidence === undefined || exitCode === undefined) {
    return reason ?? "The command did not finish.";
  }
  if (exitCode === 0) {
    return "The command succeeded, so it does not show the problem.";
  }
  if (_NOT_RUN_EXIT_CODES.has(exitCode)) {
    return `The command could not run (exit ${exitCode}).`;
  }
  if (exitCode > _MAX_FAILURE_EXIT_CODE) {
    return `The command ended with exit ${exitCode}, which is not an ordinary failure.`;
  }
  return evidence.isComplete
    ? undefined
    : "The output of the command was not kept completely.";
}

/** Saves what became of one finding and prints it. */
async function _settleFinding(
  options: Readonly<
    ReproduceOptions & { finding: FindingRecord; doubt: string | undefined }
  >,
): Promise<RoundRecord> {
  const { context, round, finding, doubt } = options;
  const settledFinding: FindingRecord =
    doubt === undefined
      ? { ...finding, status: "reproduced" }
      : {
          ...finding,
          status: "unverified",
          reason: sanitizeReasonText({
            rawReason: doubt,
            fallback: "Unknown reason.",
          }),
        };
  const savedRound = await saveRound({
    context,
    round: {
      ...round,
      findings: round.findings.map((candidate) => {
        return candidate.id === finding.id ? settledFinding : candidate;
      }),
    },
  });
  formatFinding(settledFinding).forEach((line) => {
    context.report(line);
  });
  return savedRound;
}

/**
 * Checks whether files changed while a stopped step ran its command.
 *
 * A step that stopped before its command could run has no snapshot. The saved
 * files are still the ones from before the step.
 */
async function _didFilesChangeDuring(
  options: Readonly<{ context: DeliveryContext; label: string }>,
): Promise<boolean> {
  const { context, label } = options;
  const { steps, savedTree } = context.getBuild().record;
  const step = steps.at(-1);
  if (
    step?.label !== label ||
    step.guardRunId === undefined ||
    savedTree === undefined
  ) {
    return false;
  }
  const files = await captureTreeState({
    scope: context.scope,
    retained: savedTree,
  });
  return diffTreeStates({ before: savedTree, after: files }).length > 0;
}

/**
 * Settles a finding whose command left other files behind.
 *
 * The build stops anyway. If the finding stayed `proposed`, every resume would
 * run the same command and stop again. A failure here must not hide the stop.
 */
async function _settleAfterStop(
  options: Readonly<
    ReproduceOptions & { finding: FindingRecord; label: string }
  >,
): Promise<void> {
  try {
    if (await _didFilesChangeDuring(options)) {
      const doubt = "Files changed while its command ran.";
      await _settleFinding({ ...options, doubt });
    }
  } catch {
    // The caller throws the stop itself, and saving that reports a full disk.
  }
}

/** Runs the command of one finding as a measurement of its own. */
async function _reproduceFinding(
  options: Readonly<
    ReproduceOptions & {
      conversation: BuildConversation;
      finding: FindingRecord;
    }
  >,
): Promise<RoundRecord> {
  const { context, conversation, round, finding } = options;
  if (context.signal.aborted) {
    throw new Error("The build was interrupted.");
  }
  const { checks } = context.getBuild().record;
  const label = buildStageLabel({
    kind: "reproduce",
    round: round.round,
    findingId: finding.id,
  });
  const result = await runStep({
    context,
    conversation,
    label,
    kind: "measurement",
    checks: [createCheckFromFinding({ finding, checks })],
  }).catch(async (error: unknown) => {
    await _settleAfterStop({ context, round, finding, label });
    throw error;
  });
  if (result.step.outcome !== "measured") {
    return stopAfterStep({ context, conversation, result });
  }
  return _settleFinding({ ...options, doubt: _findDoubt(result) });
}

/** Settles the findings that repeat one from an earlier round. */
async function _settleRepeats(
  options: Readonly<ReproduceOptions>,
): Promise<RoundRecord> {
  const { context } = options;
  const tried = findTriedFindings(
    context.getBuild().record.rounds.filter((candidate) => {
      return candidate.round < options.round.round;
    }),
  );
  let { round } = options;
  for (const finding of _listProposed(round)) {
    if (isRepeatedFinding({ finding, tried })) {
      const doubt =
        "It repeats a finding from an earlier round, so its command did not run.";
      round = await _settleFinding({ context, round, finding, doubt });
    }
  }
  return round;
}

/**
 * Runs the command of every proposed finding, one step each in one build child.
 *
 * Only an exit from 1 to 125 makes a finding `reproduced`. Anything else, such
 * as a refused or missing command, makes it `unverified` with the reason. Each
 * result is saved at once, so a resume repeats none. The round stays open. A
 * command that changes files stops the build, and its finding is `unverified`.
 */
export async function reproduceFindings(
  options: Readonly<ReproduceOptions>,
): Promise<RoundRecord> {
  const { context } = options;
  let round = await _settleRepeats(options);
  const proposed = _listProposed(round);
  if (proposed.length === 0) {
    return round;
  }
  context.report("Running the commands of the findings...");
  const conversation = await openStageConversation(context);
  try {
    for (const finding of proposed) {
      round = await _reproduceFinding({
        context,
        conversation,
        round,
        finding,
      });
    }
    return round;
  } finally {
    await closeConversation(conversation);
  }
}
