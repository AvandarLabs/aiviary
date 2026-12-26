import { describe, expect, it } from "vitest";
import { buildResumeFix } from "../../../guards/bindGuards/buildHooksHelpers.ts";
import type { CheckResult } from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { createBuildBeforeReview } from "../../__tests__/buildRecordTestHelpers.ts";
import type { StepEvidence } from "../../evidence/readStepEvidence.ts";
import { buildStepFix } from "../buildStepFix.ts";

const _RECORD = createBuildBeforeReview();
const _DIGEST = "a".repeat(64);

/** Builds the advice after a step whose last check ended like this. */
function _buildFix(result: Readonly<Partial<CheckResult>>): string {
  const results = [
    { id: "types", phase: "baseline", exitCode: 0 },
    {
      id: "dates",
      phase: "baseline",
      beforeDigest: _DIGEST,
      afterDigest: _DIGEST,
      ...result,
    },
  ] as CheckResult[];
  return buildStepFix({
    record: _RECORD,
    // The advice depends only on the results of the last pass.
    evidence: { results } as StepEvidence,
  });
}

describe("buildStepFix", () => {
  it("asks for a repair if a first check cannot finish", () => {
    expect(_buildFix({ failureKind: "timeout", afterDigest: "unknown" })).toBe(
      `Check dates could not finish (timeout), and resuming alone will repeat that. Repair the code or the check by hand, then run \`magpie --magpie-build --resume ${_RECORD.buildId} --accept-changes\`.`,
    );
  });

  it("asks for a repair if files changed while a first check ran", () => {
    expect(_buildFix({ exitCode: 0, afterDigest: "b".repeat(64) })).toBe(
      `Files changed while check dates ran, and resuming alone will repeat that if the check wrote them. Repair the code or the check by hand, then run \`magpie --magpie-build --resume ${_RECORD.buildId} --accept-changes\`.`,
    );
  });

  it.each<[string, Partial<CheckResult>]>([
    ["is only red", { exitCode: 1 }],
    ["was refused", { failureKind: "denied" }],
    ["was interrupted", { failureKind: "aborted" }],
    ["could not be saved", { failureKind: "storage-error" }],
    [
      "ran after the model's work",
      { phase: "completion", failureKind: "timeout" },
    ],
    // Its finding is settled by now, so no resume runs it again.
    [
      "belongs to a finding",
      { id: "fix-R1F1", failureKind: "timeout", afterDigest: "unknown" },
    ],
  ])("only resumes if the last check %s", (_name, result) => {
    expect(_buildFix(result)).toBe(buildResumeFix(_RECORD));
  });

  it("only resumes a step without evidence", () => {
    expect(buildStepFix({ record: _RECORD, evidence: undefined })).toBe(
      buildResumeFix(_RECORD),
    );
  });
});
