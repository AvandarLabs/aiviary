import { isReproducingExitCode } from "../../../guards/bindGuards/buildHooksHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import type {
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import {
  assertNotInterrupted,
  closeConversation,
  stopAfterStep,
} from "../../runDelivery/buildStopHelpers.ts";
import { openStageConversation } from "../../runDelivery/openStageConversation.ts";
import { BuildStopError } from "../../runStep/buildStopError.ts";
import { runStep } from "../../runStep/runStep.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { buildStageLabel } from "../../schedule/buildStageLabel.ts";
import {
  findTriedFindings,
  isRepeatedFinding,
} from "../../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import { createCheckFromFinding } from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import { settleFinding } from "../settleFinding.ts";

type ReproduceOptions = { context: DeliveryContext; round: RoundRecord };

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
  if (!isReproducingExitCode(exitCode)) {
    return `The command ended with exit ${exitCode}, which is not an ordinary failure.`;
  }
  return evidence.isComplete
    ? undefined
    : "The output of the command was not kept completely.";
}

/** Saves whether a command showed its finding. */
async function _settleFinding(
  options: Readonly<
    ReproduceOptions & { finding: FindingRecord; doubt: string | undefined }
  >,
): Promise<RoundRecord> {
  const { doubt, ...findingOptions } = options;
  return settleFinding({
    ...findingOptions,
    status: doubt === undefined ? "reproduced" : "unverified",
    reason: doubt,
  });
}

/**
 * Settles a finding whose command stopped the build.
 *
 * If the finding stayed `proposed`, every resume would run the same command and
 * could stop again. It stays for a resume only if a person interrupted it, or
 * if there is no snapshot, because then the command never ran. A failure here
 * must not hide the stop.
 */
async function _settleAfterStop(
  options: Readonly<
    ReproduceOptions & {
      finding: FindingRecord;
      reason: string | undefined;
      /** Run of the snapshot that every command waits for. */
      guardRunId: string | undefined;
    }
  >,
): Promise<void> {
  const { context, reason, guardRunId } = options;
  if (context.signal.aborted || guardRunId === undefined) {
    return;
  }
  const doubt = `Its command stopped the build and will not run again. ${reason ?? ""}`;
  try {
    await _settleFinding({ ...options, doubt });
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
  assertNotInterrupted(context);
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
    if (error instanceof BuildStopError) {
      const { message: reason, guardRunId } = error;
      await _settleAfterStop({ context, round, finding, reason, guardRunId });
    }
    throw error;
  });
  if (result.step.outcome !== "measured") {
    const { reason, step } = result;
    const { guardRunId } = step;
    await _settleAfterStop({ context, round, finding, reason, guardRunId });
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
 * command that stops the build, for example because it changed files, leaves
 * its finding `unverified`. If the build stops before the command runs, the
 * finding stays `proposed`.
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
