import { describe, expect, it } from "vitest";
import { makeDeclarationDigestFromChecks } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  buildDraftPromptFromProgress,
  buildExplorationPromptFromInputs,
} from "../../runPlanning/runPlanningPromptHelpers.ts";
import type { PlanProgressRecord } from "../../store/store.types.ts";
import type { TreeBinding } from "../../workspace/workspace.types.ts";
import {
  deriveCoverage,
  parseDraft,
  parseExploration,
} from "../recordsHelpers.ts";
import {
  MAX_OPTION_LABEL_CHARS,
  MAX_PLANNING_RESPONSE_BYTES,
} from "../recordsPathHelpers.ts";
import {
  createDraftPayload,
  createExplorationPayload,
  createFinding,
  padJsonToExactUtf8Bytes,
} from "./recordsTestHelpers.ts";

describe("parseDraft coverage ordering, bounds, and prompt examples", () => {
  it("accepts manual-only drafts, multiple distinct methods per task, exact 64 KiB draft bounds, and criterion-ordered coverage", () => {
    const manualOnlyDraft = parseDraft({
      text: JSON.stringify({
        version: 1,
        spec: {
          goal: "Verify invalid dates without declared checks.",
          criteria: [
            {
              id: "C1",
              statement: "February 30 returns an invalid-date result.",
            },
            { id: "C2", statement: "April 31 returns an invalid-date result." },
          ],
          exclusions: ["No timezone parsing."],
        },
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Check 30-day months.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C2",
                  manual: {
                    steps: "Call parseDate('2026-04-31').",
                    expected: "Returns invalid-date result.",
                  },
                },
              ],
            },
            {
              id: "T2",
              action: "Check February day counts.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: {
                    steps: "Call parseDate('2026-02-30').",
                    expected: "Returns invalid-date result.",
                  },
                },
              ],
            },
          ],
        },
      }),
      checkIds: [],
    });

    const manualRows = deriveCoverage(manualOnlyDraft);
    expect(
      manualRows.map((row) => {
        return [row.criterionId, row.taskId, row.method, row.verified];
      }),
    ).toEqual([
      ["C1", "T2", "manual", false],
      ["C2", "T1", "manual", false],
    ]);
    const firstManualRow = manualRows[0];
    if (firstManualRow !== undefined && firstManualRow.method === "manual") {
      firstManualRow.manual.steps = "mutated";
    }
    const originalLink = manualOnlyDraft.plan.tasks[1]?.links[0];
    expect(
      originalLink !== undefined && "manual" in originalLink
        ? originalLink.manual.steps
        : "",
    ).toBe("Call parseDate('2026-02-30').");

    const multiMethodPayload = createDraftPayload({
      plan: {
        tasks: [
          {
            id: "T1",
            action:
              "Validate dates with two distinct checks and one manual step.",
            files: ["src/date.ts"],
            links: [
              { criterionId: "C1", checkId: "dates" },
              { criterionId: "C1", checkId: "types" },
              {
                criterionId: "C1",
                manual: {
                  steps: "Inspect invalid-date output.",
                  expected: "Matches schema.",
                },
              },
              { criterionId: "C2", checkId: "dates" },
            ],
          },
        ],
      },
    });
    const exact64KiBDraft = padJsonToExactUtf8Bytes({
      payload: multiMethodPayload,
      targetBytes: MAX_PLANNING_RESPONSE_BYTES,
    });
    expect(
      parseDraft({ text: exact64KiBDraft, checkIds: ["dates", "types"] }).plan
        .tasks[0]?.links,
    ).toHaveLength(4);
    expect(() => {
      parseDraft({
        text: `${exact64KiBDraft} `,
        checkIds: ["dates", "types"],
      });
    }).toThrow();
  });

  it("accepts generated Stage 1 and Stage 2 prompt examples through parseExploration and parseDraft and reports paths on malformed links", () => {
    const extractJsonExample = (promptText: string): string => {
      const jsonLine = promptText.split("\n\n").find((block) => {
        return block.startsWith('{"version":1,');
      });
      expect(jsonLine).toBeDefined();
      return jsonLine ?? "";
    };
    const baseTree: TreeBinding = {
      runId: "0123456789abcdef0123456789abcdef",
      cwd: "/fake/project",
      cwdIdentity: { dev: "1", ino: "2" },
      sourceMode: "plain",
      declarationDigest: makeDeclarationDigestFromChecks([]),
      git: undefined,
      digest: "a".repeat(64),
      initialPaths: ["src/date.ts"],
      presentPaths: ["src/date.ts"],
      omissions: {},
      pathListing: {
        paths: ["src/date.ts"],
        omittedCount: 0,
        excludedCount: 0,
        totalCount: 1,
        byteLength: Buffer.byteLength("src/date.ts", "utf8"),
      },
    };

    // Stage 1: full depth example passes parseExploration("full").
    const fullPrompt = buildExplorationPromptFromInputs({
      goal: "Reject impossible dates",
      depth: "full",
      declarations: {
        checks: [],
        declarationDigest: makeDeclarationDigestFromChecks([]),
      },
      tree: baseTree,
      baseline: undefined,
    });
    const fullExample = extractJsonExample(fullPrompt);
    const parsedFullExample = parseExploration({
      text: fullExample,
      depth: "full",
    });
    expect(parsedFullExample.questions[0]?.kind).toBe("approach");
    expect(parsedFullExample.questions[0]?.options[0]?.label).not.toBe(
      parsedFullExample.questions[0]?.options[1]?.label,
    );
    expect(fullPrompt).toContain(
      "Every question (both approach and clarification) MUST include 2 or 3 distinct options ({id, label, consequences} for A, B, optional C), recommendedOptionId, recommendationReason, and changeCondition.",
    );
    expect(fullPrompt).toContain(
      `Every option label MUST be nonblank and at most ${MAX_OPTION_LABEL_CHARS} Unicode characters.`,
    );

    // Stage 1: standard depth example has no approach question.
    const standardPrompt = buildExplorationPromptFromInputs({
      goal: "Reject impossible dates",
      depth: "standard",
      declarations: {
        checks: [],
        declarationDigest: makeDeclarationDigestFromChecks([]),
      },
      tree: baseTree,
      baseline: undefined,
    });
    const standardExample = extractJsonExample(standardPrompt);
    const parsedStandardExample = parseExploration({
      text: standardExample,
      depth: "standard",
    });
    expect(
      parsedStandardExample.questions.every((question) => {
        return question.kind === "clarification";
      }),
    ).toBe(true);
    expect(standardPrompt).toContain("recommendedOptionId");
    expect(standardPrompt).toContain("changeCondition");
    expect(standardPrompt).toContain(
      `Every option label MUST be nonblank and at most ${MAX_OPTION_LABEL_CHARS} Unicode characters.`,
    );

    // Stage 2: empty declared checks produces a valid manual link example.
    const baseProgress: PlanProgressRecord = {
      version: 1,
      runId: baseTree.runId,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
      inputs: { goal: "Reject impossible dates", depth: "standard" },
      tree: baseTree,
      declarations: {
        checks: [],
        declarationDigest: makeDeclarationDigestFromChecks([]),
      },
      findings: [
        {
          observation: "parseDate returns null.",
          path: "src/date.ts",
          line: 1,
          excerpt: "return null",
        },
      ],
      questions: [],
      resolutions: [],
    };
    const emptyChecksPrompt = buildDraftPromptFromProgress(baseProgress);
    expect(emptyChecksPrompt).toContain(
      "List at least one explicit exclusion in spec.exclusions. Every entry of plan.tasks MUST list safe workspace-relative file targets in files and MUST NOT have an exclusions field.",
    );
    const emptyChecksExample = extractJsonExample(emptyChecksPrompt);
    expect(emptyChecksExample).toContain(
      '{"criterionId":"C1","manual":{"steps":"Inspect the result","expected":"The criterion holds"}}',
    );
    const parsedEmptyDraft = parseDraft({
      text: emptyChecksExample,
      checkIds: [],
    });
    expect(parsedEmptyDraft.plan.tasks[0]?.links[0]).toEqual({
      criterionId: "C1",
      manual: {
        steps: "Inspect the result",
        expected: "The criterion holds",
      },
    });

    // Stage 2: declared checks uses a real check ID plus manual alternative.
    const declaredChecks = [{ id: "dates", command: "pnpm test dates" }];
    const declaredDigest = makeDeclarationDigestFromChecks(declaredChecks);
    const declaredPrompt = buildDraftPromptFromProgress({
      ...baseProgress,
      tree: { ...baseTree, declarationDigest: declaredDigest },
      declarations: {
        checks: declaredChecks,
        declarationDigest: declaredDigest,
      },
    });
    const declaredExample = extractJsonExample(declaredPrompt);
    expect(declaredPrompt).toContain('"manual":{"steps"');
    const parsedDeclaredDraft = parseDraft({
      text: declaredExample,
      checkIds: ["dates"],
    });
    expect(parsedDeclaredDraft.plan.tasks[0]?.links[0]).toEqual({
      criterionId: "C1",
      checkId: "dates",
    });

    // Diagnostics: malformed manual link emits path and expected options.
    const malformedManualString = createDraftPayload({
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate calendar dates.",
            files: ["src/date.ts"],
            links: [
              { criterionId: "C1", manual: "Run test manually" },
              { criterionId: "C2", checkId: "dates" },
            ],
          },
        ],
      },
    });
    expect(() => {
      parseDraft({
        text: JSON.stringify(malformedManualString),
        checkIds: ["dates"],
      });
    }).toThrow(
      /plan\.tasks\[0\]\.links\[0\].*checkId.*manual.*steps.*expected/i,
    );

    const malformedManualNested = createDraftPayload({
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate calendar dates.",
            files: ["src/date.ts"],
            links: [
              {
                criterionId: "C1",
                manual: { steps: "   ", expected: "Sees error" },
              },
              { criterionId: "C2", checkId: "dates" },
            ],
          },
        ],
      },
    });
    expect(() => {
      parseDraft({
        text: JSON.stringify(malformedManualNested),
        checkIds: ["dates"],
      });
    }).toThrow(/plan\.tasks\[0\]\.links\[0\].*manual\.steps/i);

    const badFindingPath = createExplorationPayload({
      findings: [createFinding({ path: "../escape.ts" })],
    });
    expect(() => {
      parseExploration({ text: JSON.stringify(badFindingPath), depth: "full" });
    }).toThrow(/findings\[0\]\.path/i);
  });
});
