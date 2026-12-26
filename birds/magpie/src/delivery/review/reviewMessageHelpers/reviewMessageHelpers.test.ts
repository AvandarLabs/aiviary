import { describe, expect, it } from "vitest";
import type { Draft } from "../../../planning/records/records.types.ts";
import {
  DELIVERY_CHECKS,
  DELIVERY_TASKS,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createStep,
  createTreeState,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import type { ReviewDiff } from "../createReviewDiff/createReviewDiff.ts";
import {
  MAX_LISTED_REVIEW_PATHS,
  buildReviewMessage,
} from "./reviewMessageHelpers.ts";

const _DRAFT: Draft = {
  version: 1,
  spec: {
    goal: "Refuse invalid dates.",
    criteria: [
      { id: "C1", statement: "February 30 is refused." },
      { id: "C2", statement: "The message names the date." },
    ],
    exclusions: ["Do not add time zones."],
  },
  plan: { tasks: DELIVERY_TASKS },
};

const _DIFF: ReviewDiff = {
  text: "diff --git a/src/date.ts b/src/date.ts\n",
  includedPaths: ["src/date.ts"],
  leftOut: [{ path: "logo.png", reason: "It is binary or not UTF-8 text." }],
};

type ReviewData = Record<string, unknown> & {
  criteriaWithoutPassingEvidence: Array<{ criterionId: string }>;
  otherCriteria: Array<{ criterionId: string }>;
  checks: Array<{ id: string; result: string }>;
};

/** Builds a message and reads the data in it. */
function _buildData(
  options: Readonly<{
    build?: Partial<BuildRecord>;
    round?: 1 | 2;
    diff?: ReviewDiff;
  }> = {},
): { data: ReviewData; rules: string } {
  const { build, round = 1, diff = _DIFF } = options;
  const message = buildReviewMessage({
    build: createBuildBeforeReview(build),
    draft: _DRAFT,
    round,
    diff,
  });
  const marker = "REVIEW_DATA=";
  const start = message.lastIndexOf(marker);
  return {
    rules: message.slice(0, start),
    data: JSON.parse(message.slice(start + marker.length)) as ReviewData,
  };
}

describe("buildReviewMessage", () => {
  it("puts unproven criteria first and explains what counts", () => {
    const changedFile = { path: "src/date.ts", mode: "0644", size: 5 };
    const savedTree = {
      files: [{ ...changedFile, sha256: "b".repeat(64) }],
      absent: [],
    };
    const { data, rules } = _buildData({ build: { savedTree } });

    expect(Object.keys(data)).toEqual([
      "criteriaWithoutPassingEvidence",
      "otherCriteria",
      "checks",
      "changedPaths",
      "diff",
      "leftOutOfDiff",
    ]);
    expect(data.criteriaWithoutPassingEvidence).toMatchObject([
      { criterionId: "C2", statement: "The message names the date." },
    ]);
    expect(data.otherCriteria).toMatchObject([{ criterionId: "C1" }]);
    expect(data.checks).toEqual([
      { ...DELIVERY_CHECKS[0], result: "exit 0" },
      { ...DELIVERY_CHECKS[1], result: "exit 0" },
      { ...DELIVERY_CHECKS[2], result: "exit 0" },
      { ...DELIVERY_CHECKS[3], result: "exit 1" },
    ]);
    expect(data).toMatchObject({
      changedPaths: [{ path: "src/date.ts", change: "changed" }],
      diff: _DIFF.text,
      leftOutOfDiff: _DIFF.leftOut,
    });
    expect(rules).toMatch(
      /must fail now .* pass .* once the problem is fixed/s,
    );
    expect(rules).toContain('"version":1');
    expect(rules).toMatch(/path is relative to the project/);
    expect(rules).toMatch(/at most 2 KiB/);
    expect(rules).not.toContain("earlierFindings");
  });

  it("adds what became of earlier findings in the second round", () => {
    const findings = [
      createFinding({ id: "R1F1", status: "fixed" }),
      createFinding({ id: "R1F2", status: "unverified", reason: "It passed." }),
    ];
    const rounds = [createRound({ status: "ended", findings })];
    const { data, rules } = _buildData({ build: { rounds }, round: 2 });

    expect(Object.keys(data).at(-1)).toBe("earlierFindings");
    expect(data["earlierFindings"]).toMatchObject([
      { id: "R1F1", status: "fixed", command: findings[0]?.command },
      { id: "R1F2", status: "unverified", reason: "It passed." },
    ]);
    expect(rules).toContain("earlierFindings");
  });

  it("uses the newest result of each check, but not of a fix that was undone", () => {
    const { steps } = createBuildBeforeReview();
    const { data } = _buildData({
      build: {
        steps: [
          ...steps,
          createStep({
            stepNumber: 6,
            label: "fix R1F1",
            kind: "model",
            outcome: "verified",
            rows: createRows({ slow: 0, dates: 0 }),
          }),
          createStep({
            stepNumber: 7,
            label: "fix R1F2",
            kind: "model",
            outcome: "failed",
            rows: createRows({ "fix-R1F2": 1, dates: 1 }),
          }),
        ],
      },
    });
    expect(
      data.checks.map((check) => {
        return check.result;
      }),
    ).toEqual(["exit 0", "exit 0", "exit 0", "exit 0"]);
  });

  it("says that a check has no result, and does not count it as passed", () => {
    const { steps } = createBuildBeforeReview();
    const { data } = _buildData({
      build: {
        steps: steps.map((step) => {
          return step.label === "post-task run"
            ? {
                ...step,
                rows: [{ id: "dates", failureKind: "denied" as const }],
              }
            : step;
        }),
      },
    });
    expect(data.checks[0]?.result).toBe("no result (denied)");
    expect(data.checks[1]?.result).toBe("not run");
    expect(data.criteriaWithoutPassingEvidence).toHaveLength(2);
    expect(data.otherCriteria).toEqual([]);
  });

  it("limits long path lists and counts the rest", () => {
    const numPaths = MAX_LISTED_REVIEW_PATHS + 3;
    const paths = Array.from({ length: numPaths }, (_unused, index) => {
      return `out/${String(index).padStart(5, "0")}.ts`;
    });
    const { data } = _buildData({
      build: {
        startTree: createTreeState(),
        savedTree: {
          files: [
            ...paths.map((path) => {
              return { path, mode: "0644", size: 1, sha256: "b".repeat(64) };
            }),
            ...createTreeState().files,
          ],
          absent: [],
        },
      },
      diff: {
        text: "",
        includedPaths: [],
        leftOut: paths.map((path) => {
          return { path, reason: "The diff has no room for it." };
        }),
      },
    });
    expect(data["changedPaths"]).toHaveLength(MAX_LISTED_REVIEW_PATHS);
    expect(data["omittedChangedPaths"]).toBe(3);
    expect(data["leftOutOfDiff"]).toHaveLength(MAX_LISTED_REVIEW_PATHS);
    expect(data["omittedLeftOutOfDiff"]).toBe(3);
  });
});
