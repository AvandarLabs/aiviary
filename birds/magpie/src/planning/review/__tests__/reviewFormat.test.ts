import { expect, it } from "vitest";
import type { Review } from "../review.types.ts";
import { formatReviewForTerminal } from "../reviewFormatHelpers.ts";

it("associates escaped saved prompts with defaulted and explicit answers", () => {
  const answers = [
    {
      questionId: "Q1",
      kind: "approach",
      prompt: "First\u202e prompt",
      optionId: "A",
      label: "Same",
      consequences: "First consequence",
      source: "defaulted",
    },
    {
      questionId: "Q2",
      kind: "clarification",
      prompt: "Second\u001b prompt",
      optionId: "A",
      label: "Same",
      consequences: "Second consequence",
      source: "explicit",
    },
  ] as const;
  const review: Review = {
    goal: "Goal",
    depth: "full",
    findings: [],
    answers: [...answers],
    assumptions: [
      {
        ...answers[0],
        source: "defaulted",
        reason: "Reason",
        changeCondition: "Change",
      },
    ],
    baseline: {
      status: "none",
      message: "No baseline supplied. Checks unverified.",
    },
    checks: [],
    scopeLimits: {
      sourceMode: "git",
      cwd: "/workspace",
      treeDigest: "digest",
      eligiblePathCount: 0,
      omittedListingCount: 0,
      excludedListingCount: 0,
      omissions: {},
      notes: [],
    },
  };
  const output = formatReviewForTerminal({
    review,
    runId: "run",
    state: "pending",
  });
  expect(output).toContain("Q1 (defaulted): First\\u202e prompt");
  expect(output).toContain("Q1 (approach, defaulted): First\\u202e prompt");
  expect(output).toContain("Q2 (clarification, explicit): Second\\x1b prompt");
  expect(output).not.toContain("\u202e");
  expect(output).not.toContain("\u001b");
});
