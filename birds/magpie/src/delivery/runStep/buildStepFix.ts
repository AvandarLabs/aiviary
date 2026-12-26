import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import {
  isKnownTreeDigest,
  type CheckFailureKind,
  type CheckResult,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { StepEvidence } from "../evidence/readStepEvidence.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import { planFinalChecks } from "../schedule/scheduleHelpers.ts";

/** Failures that come from a person or the disk, not from the code or check. */
const _OUTSIDE_FAILURE_KINDS: ReadonlySet<CheckFailureKind> = new Set([
  "denied",
  "aborted",
  "storage-error",
] as const);

/** Says what a check did that ends every pass, or nothing if it did not. */
function _describeRepeatedProblem(
  result: Readonly<CheckResult>,
): string | undefined {
  const { id, failureKind, beforeDigest, afterDigest } = result;
  if (failureKind !== undefined) {
    return _OUTSIDE_FAILURE_KINDS.has(failureKind)
      ? undefined
      : `Check ${id} could not finish (${failureKind}), and resuming alone will repeat that.`;
  }
  const didFilesChange =
    isKnownTreeDigest(beforeDigest) &&
    isKnownTreeDigest(afterDigest) &&
    beforeDigest !== afterDigest;
  return didFilesChange
    ? `Files changed while check ${id} ran, and resuming alone will repeat that if the check wrote them.`
    : undefined;
}

/**
 * Builds the advice after a step that stopped the build.
 *
 * The first checks of a step run before any model work. If one cannot finish, a
 * resume only runs it again on the same files, so a person has to repair
 * something first. A pass ends at its first problem, which is why the last
 * result decides. The command of a finding does not count until its fix is
 * kept, because no resume runs it again. After every other stop, resuming is
 * enough.
 */
export function buildStepFix(
  options: Readonly<{
    record: Readonly<BuildRecord>;
    evidence: Readonly<StepEvidence> | undefined;
  }>,
): string {
  const { record, evidence } = options;
  const lastResult = evidence?.results.at(-1);
  const isRunAgain = planFinalChecks(record).checks.some((check) => {
    return check.id === lastResult?.id;
  });
  const problem =
    lastResult?.phase === "baseline" && isRunAgain
      ? _describeRepeatedProblem(lastResult)
      : undefined;
  return problem === undefined
    ? buildResumeFix(record)
    : `${problem} Repair the code or the check by hand, then run \`${buildResumeCommand(record.buildId)} --accept-changes\`.`;
}
