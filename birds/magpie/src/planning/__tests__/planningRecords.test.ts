import { describe, expect, it } from "vitest";
import { makeDeclarationDigestFromChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { resolveAnswers, type Resolution } from "../answers.ts";
import {
  MAX_CRITERIA,
  MAX_FINDINGS,
  MAX_OPTION_LABEL_CHARS,
  MAX_PLANNING_RESPONSE_BYTES,
  MAX_PROSE_BYTES,
  MAX_TASKS,
  deriveCoverage,
  parseDraft,
  parseExploration,
  type Question,
} from "../records.ts";
import { buildDraftPrompt, buildExplorationPrompt } from "../runPlanning.ts";
import type { PlanProgressRecord } from "../store.ts";
import type { TreeBinding } from "../workspace.ts";

/** Builds a valid finding fixture using the shared dates example. */
function _createFinding(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    observation:
      "parseDate currently returns null without rejecting invalid calendar dates.",
    path: "src/date.ts",
    line: 1,
    excerpt: "return null",
    ...overrides,
  };
}

/** Builds a valid question fixture with two options and recommendation B. */
function _createQuestion(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: "Q1",
    kind: "approach",
    prompt: "How should invalid calendar dates be reported to callers?",
    options: [
      {
        id: "A",
        label: "Throw RangeError",
        consequences: "Callers must wrap parseDate calls in try/catch blocks.",
      },
      {
        id: "B",
        label: "Return typed invalid-date result",
        consequences:
          "Callers handle invalid dates explicitly without exceptions.",
      },
    ],
    recommendedOptionId: "B",
    recommendationReason:
      "Typed results keep date validation composable across callers.",
    changeCondition:
      "Switch to throwing if existing callers already expect exceptions.",
    ...overrides,
  };
}

/** Builds a valid exploration JSON payload for tests. */
function _createExplorationPayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    version: 1,
    findings: [_createFinding()],
    questions: [_createQuestion()],
    ...overrides,
  };
}

/** Builds a valid draft JSON payload with many-to-many criterion coverage. */
function _createDraftPayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    version: 1,
    spec: {
      goal: "Reject impossible calendar dates such as February 30.",
      criteria: [
        {
          id: "C1",
          statement: "February 30 returns an invalid-date result.",
        },
        {
          id: "C2",
          statement: "Error details name the rejected calendar input.",
        },
      ],
      exclusions: ["Do not add timezone conversion or locale formatting."],
    },
    plan: {
      tasks: [
        {
          id: "T1",
          action: "Validate year, month, and day boundaries in parseDate.",
          files: ["src/date.ts", "test/date.test.ts"],
          links: [{ criterionId: "C1", checkId: "dates" }],
        },
        {
          id: "T2",
          action:
            "Include the rejected date string in invalid-date diagnostics.",
          files: ["src/date.ts"],
          links: [
            {
              criterionId: "C1",
              manual: {
                steps: "Call parseDate with 2026-02-30 in a node REPL.",
                expected: "Returns an invalid-date object without throwing.",
              },
            },
            { criterionId: "C2", checkId: "dates" },
          ],
        },
      ],
    },
    ...overrides,
  };
}

/** Pads a JSON payload string to an exact UTF-8 byte length using trailing spaces. */
function _padJsonToExactUtf8Bytes(
  payload: Readonly<Record<string, unknown>>,
  targetBytes: number,
): string {
  const baseText = JSON.stringify(payload);
  const currentBytes = Buffer.byteLength(baseText, "utf8");
  const paddingBytes = targetBytes - currentBytes;
  if (paddingBytes < 0) {
    throw new Error("Fixture already exceeds target byte size.");
  }
  return `${baseText}${" ".repeat(paddingBytes)}`;
}

describe("parseExploration", () => {
  it("full needs an approach", () => {
    const validFull = parseExploration({
      text: JSON.stringify(_createExplorationPayload()),
      depth: "full",
    });
    expect(validFull.questions[0]?.kind).toBe("approach");

    expect(() => {
      parseExploration({
        text: JSON.stringify(_createExplorationPayload({ questions: [] })),
        depth: "full",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            questions: [_createQuestion({ id: "Q1", kind: "clarification" })],
          }),
        ),
        depth: "full",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            questions: [
              _createQuestion({ id: "Q1", kind: "approach" }),
              _createQuestion({ id: "Q2", kind: "approach" }),
            ],
          }),
        ),
        depth: "full",
      });
    }).toThrow();
  });

  it("allows 1 approach plus 0 to 2 clarifications in full and 0 to 3 clarifications in standard", () => {
    const fullThree = parseExploration({
      text: JSON.stringify(
        _createExplorationPayload({
          questions: [
            _createQuestion({ id: "Q1", kind: "approach" }),
            _createQuestion({ id: "Q2", kind: "clarification" }),
            _createQuestion({ id: "Q3", kind: "clarification" }),
          ],
        }),
      ),
      depth: "full",
    });
    expect(fullThree.questions).toHaveLength(3);

    const standardZero = parseExploration({
      text: JSON.stringify(_createExplorationPayload({ questions: [] })),
      depth: "standard",
    });
    expect(standardZero.questions).toHaveLength(0);

    const standardThree = parseExploration({
      text: JSON.stringify(
        _createExplorationPayload({
          questions: [
            _createQuestion({ id: "Q1", kind: "clarification" }),
            _createQuestion({ id: "Q2", kind: "clarification" }),
            _createQuestion({ id: "Q3", kind: "clarification" }),
          ],
        }),
      ),
      depth: "standard",
    });
    expect(standardThree.questions).toHaveLength(3);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            questions: [_createQuestion({ id: "Q1", kind: "approach" })],
          }),
        ),
        depth: "standard",
      });
    }).toThrow();
  });

  it("enforces exact 64 KiB response, 2 KiB prose, and 120 char label limits including multibyte text", () => {
    const multibytePayload = _createExplorationPayload({
      findings: [_createFinding({ observation: "é".repeat(100) })],
    });
    const exact64KiB = _padJsonToExactUtf8Bytes(
      multibytePayload,
      MAX_PLANNING_RESPONSE_BYTES,
    );
    expect(Buffer.byteLength(exact64KiB, "utf8")).toBe(
      MAX_PLANNING_RESPONSE_BYTES,
    );
    expect(parseExploration({ text: exact64KiB, depth: "full" }).version).toBe(
      1,
    );

    const over64KiB = `${exact64KiB} `;
    expect(Buffer.byteLength(over64KiB, "utf8")).toBe(
      MAX_PLANNING_RESPONSE_BYTES + 1,
    );
    expect(() => {
      parseExploration({ text: over64KiB, depth: "full" });
    }).toThrow();

    const exact2KiBTwoByte = "é".repeat(MAX_PROSE_BYTES / 2);
    const exact2KiBFourByte = "😀".repeat(MAX_PROSE_BYTES / 4);
    expect(
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            findings: [_createFinding({ observation: exact2KiBTwoByte })],
            questions: [_createQuestion({ prompt: exact2KiBFourByte })],
          }),
        ),
        depth: "full",
      }).findings[0]?.observation,
    ).toBe(exact2KiBTwoByte);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            findings: [_createFinding({ observation: `${exact2KiBTwoByte}a` })],
          }),
        ),
        depth: "full",
      });
    }).toThrow();

    const exactLabelEmoji = "😀".repeat(MAX_OPTION_LABEL_CHARS);
    const exactLabelTwoByte = "é".repeat(MAX_OPTION_LABEL_CHARS);
    expect(
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            questions: [
              _createQuestion({
                options: [
                  {
                    id: "A",
                    label: exactLabelEmoji,
                    consequences: "Emoji label.",
                  },
                  {
                    id: "B",
                    label: exactLabelTwoByte,
                    consequences: "Accent label.",
                  },
                ],
              }),
            ],
          }),
        ),
        depth: "full",
      }).questions[0]?.options[0]?.label,
    ).toBe(exactLabelEmoji);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            questions: [
              _createQuestion({
                options: [
                  {
                    id: "A",
                    label: `${exactLabelEmoji}😀`,
                    consequences: "Too long.",
                  },
                  { id: "B", label: "Short", consequences: "Valid." },
                ],
              }),
            ],
          }),
        ),
        depth: "full",
      });
    }).toThrow();
  });

  it("rejects trailing prose, extra fields, wrong version, unpaired surrogates, and duplicate JSON keys", () => {
    const validText = JSON.stringify(_createExplorationPayload());
    expect(() => {
      parseExploration({ text: `${validText}\nDone.`, depth: "full" });
    }).toThrow();
    expect(() => {
      parseExploration({ text: `Result: ${validText}`, depth: "full" });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(_createExplorationPayload({ approved: true })),
        depth: "full",
      });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(_createExplorationPayload({ version: 2 })),
        depth: "full",
      });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            findings: [_createFinding({ command: "pnpm test" })],
          }),
        ),
        depth: "full",
      });
    }).toThrow();

    const escapedLoneSurrogate = validText.replace("return null", "\\uD800");
    expect(() => {
      parseExploration({ text: escapedLoneSurrogate, depth: "full" });
    }).toThrow();

    const rawLoneSurrogate = `${validText.slice(0, -2)}\uD800"}`;
    expect(() => {
      parseExploration({ text: rawLoneSurrogate, depth: "full" });
    }).toThrow();

    const duplicateKeyJson = `{"version":1,"version":1,"findings":[${JSON.stringify(_createFinding())}],"questions":[]}`;
    expect(() => {
      parseExploration({ text: duplicateKeyJson, depth: "standard" });
    }).toThrow();

    const protoKeyJson = `{"version":1,"__proto__":{"polluted":true},"findings":[${JSON.stringify(_createFinding())}],"questions":[]}`;
    expect(() => {
      parseExploration({ text: protoKeyJson, depth: "standard" });
    }).toThrow();

    const jsonLikeValue = parseExploration({
      text: JSON.stringify(
        _createExplorationPayload({
          findings: [
            _createFinding({
              observation: 'Handles {"version":1,"version":2} text literally.',
              excerpt: 'const text = "{\\"Q1\\":\\"A\\",\\"Q1\\":\\"B\\"}";',
            }),
          ],
          questions: [],
        }),
      ),
      depth: "standard",
    });
    expect(jsonLikeValue.findings).toHaveLength(1);
  });

  it("enforces 1 to 16 findings and rejects invalid lines, blank or multiline excerpts, and unsafe paths", () => {
    const maxFindings = Array.from({ length: MAX_FINDINGS }, (_, index) => {
      return _createFinding({ line: index + 1 });
    });
    expect(
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({ findings: maxFindings, questions: [] }),
        ),
        depth: "standard",
      }).findings,
    ).toHaveLength(MAX_FINDINGS);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({ findings: [], questions: [] }),
        ),
        depth: "standard",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({
            findings: [...maxFindings, _createFinding({ line: 17 })],
            questions: [],
          }),
        ),
        depth: "standard",
      });
    }).toThrow();

    const invalidFindings = [
      _createFinding({ observation: "   " }),
      _createFinding({ line: 0 }),
      _createFinding({ line: -3 }),
      _createFinding({ line: 1.5 }),
      _createFinding({ excerpt: "   " }),
      _createFinding({ excerpt: "line 1\nline 2" }),
      _createFinding({ path: "../outside.ts" }),
      _createFinding({ path: "/etc/passwd" }),
      _createFinding({ path: "~/secret.ts" }),
      _createFinding({ path: "@src/date.ts" }),
      _createFinding({ path: "file:///tmp/date.ts" }),
      _createFinding({ path: ".git/config" }),
      _createFinding({ path: ".env.local" }),
      _createFinding({ path: "node_modules/pkg/index.js" }),
      _createFinding({ path: "src\\date.ts" }),
      _createFinding({ path: "src//date.ts" }),
      _createFinding({ path: "./src/date.ts" }),
      _createFinding({ path: "src/date\u00A0.ts" }),
    ];

    invalidFindings.forEach((finding) => {
      expect(() => {
        parseExploration({
          text: JSON.stringify(
            _createExplorationPayload({ findings: [finding], questions: [] }),
          ),
          depth: "standard",
        });
      }).toThrow();
    });
  });

  it("rejects fourth question, ID gaps or duplicates, invalid options, and missing recommendations", () => {
    const fourQuestions = [
      _createQuestion({ id: "Q1", kind: "approach" }),
      _createQuestion({ id: "Q2", kind: "clarification" }),
      _createQuestion({ id: "Q3", kind: "clarification" }),
      _createQuestion({ id: "Q4", kind: "clarification" }),
    ];
    expect(() => {
      parseExploration({
        text: JSON.stringify(
          _createExplorationPayload({ questions: fourQuestions }),
        ),
        depth: "full",
      });
    }).toThrow();

    const invalidQuestionSets = [
      [_createQuestion({ id: "Q2", kind: "approach" })],
      [
        _createQuestion({ id: "Q1", kind: "approach" }),
        _createQuestion({ id: "Q3", kind: "clarification" }),
      ],
      [
        _createQuestion({ id: "Q1", kind: "approach" }),
        _createQuestion({ id: "Q1", kind: "clarification" }),
      ],
      [
        _createQuestion({
          options: [{ id: "A", label: "Only one", consequences: "Too few." }],
          recommendedOptionId: "A",
        }),
      ],
      [
        _createQuestion({
          options: [
            { id: "A", label: "One", consequences: "C1." },
            { id: "C", label: "Two", consequences: "C2." },
          ],
          recommendedOptionId: "A",
        }),
      ],
      [
        _createQuestion({
          options: [
            { id: "A", label: "Same", consequences: "C1." },
            { id: "B", label: " Same ", consequences: "C2." },
          ],
          recommendedOptionId: "A",
        }),
      ],
      [_createQuestion({ recommendedOptionId: "C" })],
      [_createQuestion({ recommendedOptionId: undefined })],
      [_createQuestion({ recommendationReason: "   " })],
      [_createQuestion({ changeCondition: "" })],
    ];

    invalidQuestionSets.forEach((questions) => {
      expect(() => {
        parseExploration({
          text: JSON.stringify(_createExplorationPayload({ questions })),
          depth: "full",
        });
      }).toThrow();
    });

    const threeOptionQuestion = _createQuestion({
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
          _createExplorationPayload({ questions: [threeOptionQuestion] }),
        ),
        depth: "full",
      }).questions[0]?.recommendedOptionId,
    ).toBe("C");
  });
});

describe("resolveAnswers", () => {
  const _baseQuestions: readonly Question[] = Object.freeze(
    parseExploration({
      text: JSON.stringify(
        _createExplorationPayload({
          questions: [
            _createQuestion({
              id: "Q1",
              kind: "approach",
              recommendedOptionId: "B",
            }),
            _createQuestion({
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
    const resolved = resolveAnswers({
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
    const partial = resolveAnswers({
      questions: _baseQuestions,
      resolutions: [],
      answers: '{"Q2":"C"}',
      assumeDefaults: false,
    });
    expect(partial).toEqual([
      { questionId: "Q2", optionId: "C", source: "explicit" },
    ]);

    const completedWithDefault = resolveAnswers({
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

    const explicitRecommendation = resolveAnswers({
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
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"A","Q1":"B"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"A","\\u00511":"B"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"\\u0051\\u0031":"A","Q1":"A"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"\\uD800":"A"}',
        assumeDefaults: false,
      });
    }).toThrow();

    expect(() => {
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: '{"Q1":"\\uD800"}',
        assumeDefaults: false,
      });
    }).toThrow();

    const oversizedAnswers = `{"Q1":"A"${" ".repeat(MAX_PLANNING_RESPONSE_BYTES)}}`;
    expect(() => {
      resolveAnswers({
        questions: _baseQuestions,
        resolutions: [],
        answers: oversizedAnswers,
        assumeDefaults: false,
      });
    }).toThrow();
  });

  it("validates the entire flat map atomically and rejects mixed modes, unknown, resolved, and invalid choices", () => {
    const prior: readonly Resolution[] = Object.freeze([
      { questionId: "Q1", optionId: "A", source: "explicit" },
    ]);

    const invalidCalls = [
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A"}',
          assumeDefaults: true,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: "{}",
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","Q9":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"__proto__":"A"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":123}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","__proto__":{"a":1}}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A","\\u005f_proto__":"B"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: prior,
          answers: '{"Q1":"B","Q2":"A"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"C"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"default"}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":1}',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '["A"]',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [],
          answers: '{"Q1":"A"} extra',
          assumeDefaults: false,
        });
      },
      () => {
        resolveAnswers({
          questions: _baseQuestions,
          resolutions: [
            { questionId: "Q1", optionId: "A", source: "explicit" },
            { questionId: "Q2", optionId: "B", source: "explicit" },
          ],
          assumeDefaults: true,
        });
      },
      () => {
        resolveAnswers({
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

describe("parseDraft and deriveCoverage", () => {
  it("many-to-many", () => {
    const draft = parseDraft({
      text: JSON.stringify(_createDraftPayload()),
      checkIds: ["dates"],
    });
    const rows = deriveCoverage(draft);

    expect(
      rows.map((row) => {
        return [row.criterionId, row.taskId];
      }),
    ).toEqual([
      ["C1", "T1"],
      ["C1", "T2"],
      ["C2", "T2"],
    ]);

    const manualRow = rows[1];
    expect(manualRow).toMatchObject({
      criterionId: "C1",
      taskId: "T2",
      method: "manual",
      verified: false,
    });
  });

  it("enforces 1 to 32 criteria and tasks, unique ordered IDs, and nonempty exclusions", () => {
    const maxCriteria = Array.from({ length: MAX_CRITERIA }, (_, index) => {
      return {
        id: `C${index + 1}`,
        statement: `Criterion statement ${index + 1}.`,
      };
    });
    const maxTasks = Array.from({ length: MAX_TASKS }, (_, index) => {
      return {
        id: `T${index + 1}`,
        action: `Implement criterion ${index + 1}.`,
        files: [`src/file-${index + 1}.ts`],
        links: [{ criterionId: `C${index + 1}`, checkId: "dates" }],
      };
    });

    const maxDraft = parseDraft({
      text: JSON.stringify({
        version: 1,
        spec: {
          goal: "Cover all 32 criteria across 32 tasks.",
          criteria: maxCriteria,
          exclusions: ["No unrelated refactors."],
        },
        plan: { tasks: maxTasks },
      }),
      checkIds: ["dates"],
    });
    expect(maxDraft.spec.criteria).toHaveLength(MAX_CRITERIA);
    expect(maxDraft.plan.tasks).toHaveLength(MAX_TASKS);

    expect(() => {
      parseDraft({
        text: JSON.stringify({
          version: 1,
          spec: {
            goal: "Too many criteria.",
            criteria: [
              ...maxCriteria,
              { id: "C33", statement: "Criterion 33." },
            ],
            exclusions: ["None extra."],
          },
          plan: { tasks: maxTasks },
        }),
        checkIds: ["dates"],
      });
    }).toThrow();

    expect(() => {
      parseDraft({
        text: JSON.stringify({
          version: 1,
          spec: {
            goal: "Too many tasks.",
            criteria: maxCriteria,
            exclusions: ["None extra."],
          },
          plan: {
            tasks: [
              ...maxTasks,
              {
                id: "T33",
                action: "Extra task.",
                files: ["src/extra.ts"],
                links: [{ criterionId: "C1", checkId: "dates" }],
              },
            ],
          },
        }),
        checkIds: ["dates"],
      });
    }).toThrow();

    const badStructurePayloads = [
      _createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [],
          exclusions: ["No extras."],
        },
      }),
      _createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [
            { id: "C1", statement: "Same statement." },
            { id: "C2", statement: " Same statement. " },
          ],
          exclusions: ["No extras."],
        },
      }),
      _createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [{ id: "C2", statement: "Gap at C1." }],
          exclusions: ["No extras."],
        },
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Work.",
              files: ["src/date.ts"],
              links: [{ criterionId: "C2", checkId: "dates" }],
            },
          ],
        },
      }),
      _createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [{ id: "C1", statement: "Valid." }],
          exclusions: [],
        },
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Work.",
              files: ["src/date.ts"],
              links: [{ criterionId: "C1", checkId: "dates" }],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T2",
              action: "Gap at T1.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
    ];

    badStructurePayloads.forEach((payload) => {
      expect(() => {
        parseDraft({ text: JSON.stringify(payload), checkIds: ["dates"] });
      }).toThrow();
    });
  });

  it("rejects duplicate links, orphan tasks, omitted criteria, copied commands, empty methods, extra fields, and unsafe paths", () => {
    const invalidDrafts = [
      _createDraftPayload({ approved: true }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate check link.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate manual link.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "Run test", expected: "Sees error" },
                },
                {
                  criterionId: "C1",
                  manual: { steps: " Run test ", expected: " Sees error " },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Cover criteria.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
            {
              id: "T2",
              action: "Orphan task.",
              files: ["src/other.ts"],
              links: [],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Omit C2.",
              files: ["src/date.ts"],
              links: [{ criterionId: "C1", checkId: "dates" }],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Reference unknown criterion C3.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
                { criterionId: "C3", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Use copied command as checkId.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "pnpm test dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Include command extra field.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  checkId: "dates",
                  command: "pnpm test dates",
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Empty method.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Both checkId and manual.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  checkId: "dates",
                  manual: { steps: "Run", expected: "Pass" },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Blank manual steps.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "   ", expected: "Sees error." },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Blank manual expected.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "Run node.", expected: "" },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Unsafe target path.",
              files: ["../escape.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Protected target path.",
              files: [".env.production"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      _createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate target file.",
              files: ["src/date.ts", "src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
    ];

    invalidDrafts.forEach((payload) => {
      expect(() => {
        parseDraft({ text: JSON.stringify(payload), checkIds: ["dates"] });
      }).toThrow();
    });

    expect(() => {
      parseDraft({
        text: JSON.stringify(_createDraftPayload()),
        checkIds: [],
      });
    }).toThrow();

    expect(() => {
      parseDraft({
        text: JSON.stringify(_createDraftPayload()),
        checkIds: ["pnpm test dates"],
      });
    }).toThrow();
  });

  it("supports manual-only drafts, multiple distinct methods per task, exact 64 KiB draft bounds, and criterion-ordered coverage", () => {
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

    const multiMethodPayload = _createDraftPayload({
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
    const exact64KiBDraft = _padJsonToExactUtf8Bytes(
      multiMethodPayload,
      MAX_PLANNING_RESPONSE_BYTES,
    );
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

  it("validates generated Stage 1 and Stage 2 prompt examples directly through parseExploration and parseDraft and reports paths on malformed links", () => {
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

    // Stage 1: full depth example passes parseExploration("full") with distinct labels.
    const fullPrompt = buildExplorationPrompt({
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

    // Stage 1: standard depth example passes parseExploration("standard") with no approach question.
    const standardPrompt = buildExplorationPrompt({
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
    const emptyChecksPrompt = buildDraftPrompt(baseProgress);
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

    // Stage 2: declared checks uses a real declared check ID and documents manual alternative.
    const declaredChecks = [{ id: "dates", command: "pnpm test dates" }];
    const declaredDigest = makeDeclarationDigestFromChecks(declaredChecks);
    const declaredPrompt = buildDraftPrompt({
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

    // Diagnostics: malformed manual link emits failing path and expected alternatives.
    const malformedManualString = _createDraftPayload({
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

    const malformedManualNested = _createDraftPayload({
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

    const badFindingPath = _createExplorationPayload({
      findings: [_createFinding({ path: "../escape.ts" })],
    });
    expect(() => {
      parseExploration({ text: JSON.stringify(badFindingPath), depth: "full" });
    }).toThrow(/findings\[0\]\.path/i);
  });
});
