import type { FindingRecord } from "../records/delivery.types.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { createCheckFromFinding } from "../schedule/scheduleHelpers/scheduleHelpers.ts";
import { readStepResults } from "./readStepEvidence.ts";

/**
 * Reads the end of what a finding's command printed when it failed, at most
 * 4 KiB.
 *
 * It comes from the ledger of the measurement, so a resumed build has it too.
 * The fix runs the command again anyway. Output that is gone is therefore said
 * to be gone, and does not stop the build.
 */
export async function readReproductionOutput(
  options: Readonly<{
    context: DeliveryContext;
    round: 1 | 2;
    finding: Readonly<FindingRecord>;
  }>,
): Promise<string> {
  const { context, round, finding } = options;
  const { checks, steps } = context.getBuild().record;
  const label = buildStageLabel({
    kind: "reproduce",
    round,
    findingId: finding.id,
  });
  const guardRunId = steps.findLast((step) => {
    return step.label === label && step.outcome === "measured";
  })?.guardRunId;
  const results =
    guardRunId === undefined
      ? undefined
      : await readStepResults({
          scope: context.scope,
          checks: [createCheckFromFinding({ finding, checks })],
          guardRunId,
        }).catch(() => {
          return undefined;
        });
  const tail = results?.[0]?.tail;
  if (tail === undefined) {
    return "(The output is no longer available.)";
  }
  return tail.trim() === "" ? "(The command printed nothing.)" : tail;
}
