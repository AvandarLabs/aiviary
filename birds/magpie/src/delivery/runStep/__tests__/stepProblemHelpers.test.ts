import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { StepEvidence } from "../../evidence/readStepEvidence.ts";
import type { CheckRow, StepOutcome } from "../../records/delivery.types.ts";
import { DATES_CHECK } from "./runStepTestHelpers.ts";
import { findEvidenceProblem } from "../stepProblemHelpers.ts";

const _RED: CheckRow = { id: "dates", exitCode: 1 };
const _GREEN: CheckRow = { id: "dates", exitCode: 0 };
const _TIMED_OUT: CheckRow = { id: "dates", failureKind: "timeout" };

/** Creates evidence of a fix that turned `dates` green. */
function _createEvidence(
  overrides: Readonly<
    Partial<StepEvidence> & {
      lastPhase?: CheckResult["phase"];
      lastAttempt?: number;
    }
  > = {},
): StepEvidence {
  const {
    lastPhase = "completion",
    lastAttempt = lastPhase === "completion" ? 1 : 0,
    ...evidence
  } = overrides;
  return {
    verdict: "verified",
    startRows: [_RED],
    rows: [_GREEN],
    // Only the phase and attempt of a result are read here.
    results: [{ phase: lastPhase, attempt: lastAttempt } as CheckResult],
    repairs: 0,
    isComplete: true,
    isTreeStable: true,
    isCurrent: true,
    ...evidence,
  };
}

/** Judges a model step, or a measurement without a completion pass. */
function _findProblem(
  options: Readonly<{
    outcome: StepOutcome;
    evidence: StepEvidence;
    requiresFailing?: string;
  }>,
): string | undefined {
  const { outcome, evidence, requiresFailing } = options;
  return findEvidenceProblem({
    request: {
      label: "T2",
      kind: outcome === "measured" ? "measurement" : "model",
      checks: [DATES_CHECK],
      requiresFailing,
    },
    outcome,
    evidence,
    changes: [{ path: "made.txt", change: "added" }],
  });
}

describe("findEvidenceProblem", () => {
  it("accepts evidence that fits the outcome", () => {
    expect(
      _findProblem({ outcome: "verified", evidence: _createEvidence() }),
    ).toBeUndefined();
    expect(
      _findProblem({
        outcome: "failed",
        evidence: _createEvidence({ verdict: "failed", rows: [_RED] }),
      }),
    ).toBeUndefined();
    expect(
      _findProblem({
        outcome: "measured",
        evidence: _createEvidence({
          verdict: "unverified",
          rows: [_TIMED_OUT],
          isComplete: false,
          lastPhase: "baseline",
        }),
      }),
    ).toBeUndefined();
  });

  it("does not compare files after work that no check followed", () => {
    expect(
      _findProblem({
        outcome: "unverified",
        evidence: _createEvidence({
          verdict: "unverified",
          isCurrent: false,
          lastPhase: "baseline",
        }),
      }),
    ).toBeUndefined();
  });

  it("does not blame the model's own repair that no check followed", () => {
    const brokenOff = { verdict: "unverified", isCurrent: false } as const;
    expect(
      _findProblem({
        outcome: "unverified",
        evidence: _createEvidence({ ...brokenOff, rows: [_RED], repairs: 1 }),
      }),
    ).toBeUndefined();
    expect(
      _findProblem({
        outcome: "unverified",
        evidence: _createEvidence({ ...brokenOff, repairs: 1, lastAttempt: 2 }),
      }),
    ).toMatch(/changed after/);
  });

  it("accepts a rejected fix whose own checks changed files", () => {
    const evidence = _createEvidence({
      verdict: "unverified",
      startRows: [{ id: "dates", exitCode: 1 }],
      isTreeStable: false,
    });
    expect(
      _findProblem({
        outcome: "unverified",
        requiresFailing: "dates",
        evidence,
      }),
    ).toBeUndefined();
    expect(_findProblem({ outcome: "unverified", evidence })).toMatch(
      /changed while/,
    );
  });

  it("accepts a failed fix whose files changed after its checks", () => {
    const evidence = _createEvidence({
      verdict: "failed",
      startRows: [{ id: "dates", exitCode: 1 }],
      isCurrent: false,
    });
    const fix = { outcome: "failed", requiresFailing: "dates" } as const;
    expect(_findProblem({ ...fix, evidence })).toBeUndefined();
    expect(_findProblem({ outcome: "failed", evidence })).toMatch(
      /changed after/,
    );
    expect(
      _findProblem({ ...fix, evidence: { ...evidence, isComplete: false } }),
    ).toMatch(/not complete|changed after/);
  });

  it.each<[string, StepOutcome, Partial<StepEvidence>, RegExp]>([
    ["another verdict", "verified", { verdict: "failed" }, /says failed/],
    ["an incomplete pass", "verified", { isComplete: false }, /not complete/],
    ["no known scan", "verified", { isCurrent: undefined }, /not complete/],
    ["later changes", "verified", { isCurrent: false }, /changed after/],
    ["an unstable tree", "verified", { isTreeStable: false }, /changed while/],
    [
      "a measurement that changed files",
      "measured",
      { verdict: "unverified", isTreeStable: false },
      /changed while.*made\.txt/,
    ],
    [
      "a timeout that changed files",
      "measured",
      { verdict: "unverified", rows: [_TIMED_OUT], isCurrent: false },
      /^Check dates did not finish \(timeout\)\. Files changed after.*made\.txt/,
    ],
  ])("refuses %s", (_label, outcome, overrides, problem) => {
    expect(
      _findProblem({ outcome, evidence: _createEvidence(overrides) }),
    ).toMatch(problem);
  });

  it("refuses a pass without checks after the model's work", () => {
    expect(
      _findProblem({
        outcome: "verified",
        evidence: _createEvidence({ lastPhase: "baseline" }),
      }),
    ).toMatch(/no checks after/);
  });

  it.each([0, 127])(
    "refuses a fix whose check exited %i before",
    (exitCode) => {
      expect(
        _findProblem({
          outcome: "verified",
          requiresFailing: "dates",
          evidence: _createEvidence({ startRows: [{ id: "dates", exitCode }] }),
        }),
      ).toMatch(/did not fail before/);
    },
  );

  it("refuses to drop a finding that was reproduced", () => {
    expect(
      _findProblem({
        outcome: "not-reproduced",
        requiresFailing: "dates",
        evidence: _createEvidence({
          verdict: "unverified",
          lastPhase: "baseline",
        }),
      }),
    ).toMatch(/failed before the fix/);
  });
});
