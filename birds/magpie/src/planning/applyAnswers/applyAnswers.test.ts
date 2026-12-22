import { describe, expect, it } from "vitest";
import {
  createExplorationPayload,
  createQuestion,
} from "../records/__tests__/recordsTestHelpers.ts";
import { parseExploration, type Question } from "../records/recordsHelpers.ts";
import { MAX_PLANNING_RESPONSE_BYTES } from "../records/recordsPathHelpers.ts";
import { applyAnswers, type Resolution } from "./applyAnswers.ts";

describe("applyAnswers", () => {
  const _baseQuestions: readonly Question[] = Object.freeze(
    parseExploration({
      text: JSON.stringify(
        createExplorationPayload({
          questions: [
            createQuestion({
              id: "Q1",
              kind: "approach",
              recommendedOptionId: "B",
            }),
            createQuestion({
              id: "Q2",
              kind: "clarification",
              options: [
                {
                  id: "A",
                  label: "Strict ISO only",
                  consequences: "Rejects slashes.",
                },
                {
                  id: "B",
                  label: "ISO and slash",
                  consequences: "Wider parser surface.",
                },
                {
                  id: "C",
                  label: "Custom parser",
                  consequences: "Extra code.",
                },
              ],
              recommendedOptionId: "A",
              recommendationReason:
                "Strict ISO avoids ambiguous month/day order.",
              changeCondition:
                "Expand if legacy slash dates appear in fixtures.",
            }),
          ],
        }),
      ),
      depth: "full",
    }).questions,
  );

  it("B stays B", () => {
    const existing: readonly Resolution[] = Object.freeze([]);
    const resolved = applyAnswers({
      questions: _baseQuestions,
      resolutions: existing,
      answers: '{"Q1":"dismiss"}',
      assumeDefaults: false,
    });

    expect(resolved[0]).toMatchObject({
      questionId: "Q1",
      optionId: "B",
      source: "dismissed",
      reason: _baseQuestions[0]?.recommendationReason,
      changeCondition: _baseQuestions[0]?.changeCondition,
    });
    expect(existing).toHaveLength(0);
    expect(_baseQuestions[0]?.recommendedOptionId).toBe("B");
  });

  it("distinguishes explicit, dismissed, and defaulted while supporting partial maps in order", () => {
    const partial = applyAnswers({
      questions: _baseQuestions,
      resolutions: [],
      answers: '{"Q2":"C"}',
      assumeDefaults: false,
    });
    expect(partial).toEqual([
      { questionId: "Q2", optionId: "C", source: "explicit" },
    ]);

    const completedWithDefault = applyAnswers({
      questions: _baseQuestions,
      resolutions: Object.freeze(partial),
      assumeDefaults: true,
    });
    expect(completedWithDefault).toEqual([
      {
        questionId: "Q1",
        optionId: "B",
        source: "defaulted",
        reason: _baseQuestions[0]?.recommendationReason,
        changeCondition: _baseQuestions[0]?.changeCondition,
      },
      { questionId: "Q2", optionId: "C", source: "explicit" },
    ]);

    const explicitRecommendation = applyAnswers({
      questions: _baseQuestions,
      resolutions: [],
      answers: '{"Q1":"B"}',
      assumeDefaults: false,
    });
    expect(explicitRecommendation).toEqual([
      { questionId: "Q1", optionId: "B", source: "explicit" },
    ]);
  });

  it("detects duplicate decoded keys before JSON collapses them, including escaped Q1", () => {
    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"A","Q1":"B"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"A","\\u00511":"B"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"\\u0051\\u0031":"A","Q1":"A"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"\\uD800":"A"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"\\uD800"}',
        assumeDefaults: false,
      });
    }).toThrow();

    const oversizedAnswers = `{"Q1":"A"${" ".repeat(MAX_PLANNING_RESPONSE_BYTES)}}`;
    expect(() => {
      applyAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: oversizedAnswers,
        assumeDefaults: false,
      });
    }).toThrow();
  });

  it("rejects mixed modes, unknown, resolved, and invalid choices atomically across the flat map", () => {
    const prior: readonly Resolution[] = Object.freeze([
      { questionId: "Q1", optionId: "A", source: "explicit" },
    ]);

    const invalidCalls = [
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A"}',
          assumeDefaults: true,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: "{}",
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","Q9":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"__proto__":"A"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":123}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":{"a":1}}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","\\u005f_proto__":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: prior,
          answers: '{"Q1":"B","Q2":"A"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"C"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"default"}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":1}',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '["A"]',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A"} extra',
          assumeDefaults: false,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [
            { questionId: "Q1", optionId: "A", source: "explicit" },
            { questionId: "Q2", optionId: "B", source: "explicit" },
          ],
          assumeDefaults: true,
        });
      },
      () => {
        applyAnswers({
          questions: _baseQuestions,
          resolutions: [
            {
              questionId: "Q1",
              optionId: "A",
              source: "dismissed",
              reason: _baseQuestions[0]?.recommendationReason ?? "r",
              changeCondition: _baseQuestions[0]?.changeCondition ?? "c",
            },
          ],
          answers: '{"Q2":"A"}',
          assumeDefaults: false,
        });
      },
    ];

    invalidCalls.forEach((invoke) => {
      expect(invoke).toThrow();
    });
    expect(prior).toHaveLength(1);
  });
});
