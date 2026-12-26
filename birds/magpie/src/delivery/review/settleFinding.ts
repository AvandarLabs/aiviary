import { sanitizeReasonText } from "../../guards/evidence/completion/completionHelpers.ts";
import type { FindingRecord, RoundRecord } from "../records/delivery.types.ts";
import { formatFinding } from "../report/reportFormatHelpers.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { saveRound } from "./saveRound.ts";

type SettledFindingOptions = {
  finding: Readonly<FindingRecord>;
  status: FindingRecord["status"];
  /** Why, in any text. It is escaped here. */
  reason?: string;
};

/** Creates a finding with a new status and a reason that is safe to print. */
export function createSettledFinding(
  options: Readonly<SettledFindingOptions>,
): FindingRecord {
  const { finding, status, reason } = options;
  return {
    ...finding,
    status,
    reason:
      reason === undefined
        ? undefined
        : sanitizeReasonText({
            rawReason: reason,
            fallback: "Unknown reason.",
          }),
  };
}

/** Creates a round with one finding in place of its older version. */
export function createRoundWithFinding(
  options: Readonly<{
    round: Readonly<RoundRecord>;
    finding: FindingRecord;
  }>,
): RoundRecord {
  const { round, finding } = options;
  return {
    ...round,
    findings: round.findings.map((candidate) => {
      return candidate.id === finding.id ? finding : candidate;
    }),
  };
}

/** Prints what became of a finding. */
export function reportFinding(
  options: Readonly<{
    context: Readonly<DeliveryContext>;
    finding: Readonly<FindingRecord>;
  }>,
): void {
  const { context, finding } = options;
  formatFinding(finding).forEach((line) => {
    context.report(line);
  });
}

/** Saves what became of one finding and prints it. */
export async function settleFinding(
  options: Readonly<
    SettledFindingOptions & { context: DeliveryContext; round: RoundRecord }
  >,
): Promise<RoundRecord> {
  const { context, round } = options;
  const finding = createSettledFinding(options);
  const savedRound = await saveRound({
    context,
    round: createRoundWithFinding({ round, finding }),
  });
  reportFinding({ context, finding });
  return savedRound;
}
