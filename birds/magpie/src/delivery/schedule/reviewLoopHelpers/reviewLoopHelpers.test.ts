import { describe, expect, it } from "vitest";
import {
  createBuildBeforeReview,
  createFinding,
  createRound,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type {
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import {
  LOOP_END_REASONS,
  decideAfterRound,
  isRepeatedFinding,
} from "./reviewLoopHelpers.ts";

describe("isRepeatedFinding", () => {
  const triedFinding = createFinding({ id: "R1F1", status: "open" });
  const samePlace = {
    path: triedFinding.path,
    excerpt: triedFinding.excerpt,
    criterionId: triedFinding.criterionId,
  };

  it.each<[string, boolean, Partial<FindingRecord>]>([
    ["same command elsewhere", true, { command: triedFinding.command }],
    ["same path, excerpt and criterion", true, samePlace],
    ["same place on another line", true, { ...samePlace, line: 40 }],
    ["another path", false, { ...samePlace, path: "src/other.ts" }],
    ["another excerpt", false, { ...samePlace, excerpt: "return 0;" }],
    ["another criterion", false, { ...samePlace, criterionId: "C2" }],
    ["no criterion", false, { ...samePlace, criterionId: undefined }],
    ["nothing in common", false, {}],
  ])("%s: repeated is %s", (_label, isRepeated, overrides) => {
    const finding = createFinding({ id: "R2F1", ...overrides });
    expect(isRepeatedFinding({ finding, tried: [triedFinding] })).toBe(
      isRepeated,
    );
  });

  it("finds no repeat when nothing was tried", () => {
    const finding = createFinding({ id: "R1F1" });
    expect(isRepeatedFinding({ finding, tried: [] })).toBe(false);
  });
});

describe("decideAfterRound", () => {
  const keptFinding = createFinding({ id: "R1F1", status: "fixed" });
  const openFinding = createFinding({ id: "R1F2", status: "open" });
  const firstRound = createRound({
    status: "ended",
    findings: [keptFinding, openFinding],
  });

  it("starts the second round after a kept fix", () => {
    const build = createBuildBeforeReview({ rounds: [firstRound] });
    expect(decideAfterRound(build)).toEqual({ kind: "review", round: 2 });
  });

  it.each<[keyof typeof LOOP_END_REASONS, RoundRecord[]]>([
    ["incompleteReview", [createRound({ status: "incomplete" })]],
    [
      "guardBudget",
      [{ ...firstRound, endReason: LOOP_END_REASONS.guardBudget }],
    ],
    [
      "repeatedFinding",
      [
        firstRound,
        createRound({
          round: 2,
          findings: [
            createFinding({
              id: "R2F1",
              status: "unverified",
              command: openFinding.command,
            }),
          ],
        }),
      ],
    ],
    ["noFindings", [createRound()]],
    [
      "nothingReproduced",
      [
        createRound({
          findings: [createFinding({ id: "R1F1", status: "unverified" })],
        }),
      ],
    ],
    ["noKeptFix", [createRound({ findings: [openFinding] })]],
    [
      "roundLimit",
      [
        firstRound,
        createRound({
          round: 2,
          findings: [createFinding({ id: "R2F1", status: "fixed" })],
        }),
      ],
    ],
  ])("ends the loop with the reason %s", (reasonName, rounds) => {
    expect(decideAfterRound(createBuildBeforeReview({ rounds }))).toEqual({
      kind: "final",
      reason: LOOP_END_REASONS[reasonName],
    });
  });

  it("gives every end its own reason", () => {
    const reasons = Object.values(LOOP_END_REASONS);
    expect(new Set(reasons).size).toBe(reasons.length);
  });

  it("does not call a finding repeated when it was never tried", () => {
    const refusedFinding = createFinding({ id: "R1F3", status: "unverified" });
    const build = createBuildBeforeReview({
      rounds: [
        { ...firstRound, findings: [keptFinding, refusedFinding] },
        createRound({
          round: 2,
          findings: [
            createFinding({
              id: "R2F1",
              status: "fixed",
              command: refusedFinding.command,
            }),
          ],
        }),
      ],
    });
    expect(decideAfterRound(build)).toEqual({
      kind: "final",
      reason: LOOP_END_REASONS.roundLimit,
    });
  });

  it("refuses to decide before the first round", () => {
    expect(() => {
      return decideAfterRound(createBuildBeforeReview());
    }).toThrow("No review round has been recorded.");
  });
});
