import { describe, expect, it } from "vitest";
import { parseExploration } from "../recordsHelpers.ts";
import { MAX_FINDINGS } from "../recordsPathHelpers.ts";
import {
  createExplorationPayload,
  createFinding,
  createQuestion,
} from "./recordsTestHelpers.ts";

describe("parseExploration findings and question validation", () => {
  it("enforces 1 to 16 findings and rejects invalid lines, blank or multiline excerpts, and unsafe paths", () => {
    const maxFindings = Array.from({ length: MAX_FINDINGS }, (_, index) => {
      return createFinding({ line: index + 1 });
    });
    expect(
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({ findings: maxFindings, questions: [] }),
        ),
        depth: "standard",
      }).findings,
    ).toHaveLength(MAX_FINDINGS);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({ findings: [], questions: [] }),
        ),
        depth: "standard",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            findings: [...maxFindings, createFinding({ line: 17 })],
            questions: [],
          }),
        ),
        depth: "standard",
      });
    }).toThrow();

    const invalidFindings = [
      createFinding({ observation: "   " }),
      createFinding({ line: 0 }),
      createFinding({ line: -3 }),
      createFinding({ line: 1.5 }),
      createFinding({ excerpt: "   " }),
      createFinding({ excerpt: "line 1\nline 2" }),
      createFinding({ path: "../outside.ts" }),
      createFinding({ path: "/etc/passwd" }),
      createFinding({ path: "~/secret.ts" }),
      createFinding({ path: "@src/date.ts" }),
      createFinding({ path: "file:///tmp/date.ts" }),
      createFinding({ path: ".git/config" }),
      createFinding({ path: ".env.local" }),
      createFinding({ path: "node_modules/pkg/index.js" }),
      createFinding({ path: "src\\date.ts" }),
      createFinding({ path: "src//date.ts" }),
      createFinding({ path: "./src/date.ts" }),
      createFinding({ path: "src/date\u00A0.ts" }),
    ];

    invalidFindings.forEach((finding) => {
      expect(() => {
        parseExploration({
          text: JSON.stringify(
            createExplorationPayload({ findings: [finding], questions: [] }),
          ),
          depth: "standard",
        });
      }).toThrow();
    });
  });

  it("rejects fourth question, ID gaps or duplicates, invalid options, and missing recommendations", () => {
    const fourQuestions = [
      createQuestion({ id: "Q1", kind: "approach" }),
      createQuestion({ id: "Q2", kind: "clarification" }),
      createQuestion({ id: "Q3", kind: "clarification" }),
      createQuestion({ id: "Q4", kind: "clarification" }),
    ];
    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({ questions: fourQuestions }),
        ),
        depth: "full",
      });
    }).toThrow();

    const invalidQuestionSets = [
      [createQuestion({ id: "Q2", kind: "approach" })],
      [
        createQuestion({ id: "Q1", kind: "approach" }),
        createQuestion({ id: "Q3", kind: "clarification" }),
      ],
      [
        createQuestion({ id: "Q1", kind: "approach" }),
        createQuestion({ id: "Q1", kind: "clarification" }),
      ],
      [
        createQuestion({
          options: [{ id: "A", label: "Only one", consequences: "Too few." }],
          recommendedOptionId: "A",
        }),
      ],
      [
        createQuestion({
          options: [
            { id: "A", label: "One", consequences: "C1." },
            { id: "C", label: "Two", consequences: "C2." },
          ],
          recommendedOptionId: "A",
        }),
      ],
      [
        createQuestion({
          options: [
            { id: "A", label: "Same", consequences: "C1." },
            { id: "B", label: " Same ", consequences: "C2." },
          ],
          recommendedOptionId: "A",
        }),
      ],
      [createQuestion({ recommendedOptionId: "C" })],
      [createQuestion({ recommendedOptionId: undefined })],
      [createQuestion({ recommendationReason: "   " })],
      [createQuestion({ changeCondition: "" })],
    ];

    invalidQuestionSets.forEach((questions) => {
      expect(() => {
        parseExploration({
          text: JSON.stringify(createExplorationPayload({ questions })),
          depth: "full",
        });
      }).toThrow();
    });

    const threeOptionQuestion = createQuestion({
      options: [
        {
          id: "A",
          label: "Option A \u001b[31mred\u001b[0m",
          consequences: "Ansi ok at parse.",
        },
        {
          id: "B",
          label: "Option B \u202Ebidi",
          consequences: "Bidi ok at parse.",
        },
        { id: "C", label: "Option C", consequences: "Third option." },
      ],
      recommendedOptionId: "C",
    });
    expect(
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({ questions: [threeOptionQuestion] }),
        ),
        depth: "full",
      }).questions[0]?.recommendedOptionId,
    ).toBe("C");
  });
});
