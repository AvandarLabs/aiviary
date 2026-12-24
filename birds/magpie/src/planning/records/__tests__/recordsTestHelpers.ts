/** Builds a valid finding fixture using the shared dates example. */
export function createFinding(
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
export function createQuestion(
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
export function createExplorationPayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    version: 1,
    findings: [createFinding()],
    questions: [createQuestion()],
    ...overrides,
  };
}

function _createCoverageFixturePlan(): Record<string, unknown> {
  return {
    tasks: [
      {
        id: "T1",
        action: "Validate year, month, and day boundaries in parseDate.",
        files: ["src/date.ts", "test/date.test.ts"],
        links: [{ criterionId: "C1", checkId: "dates" }],
      },
      {
        id: "T2",
        action: "Include the rejected date string in invalid-date diagnostics.",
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
  };
}

/** Builds a valid draft JSON payload with many-to-many criterion coverage. */
export function createDraftPayload(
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
    plan: _createCoverageFixturePlan(),
    ...overrides,
  };
}

/** Pads a JSON payload string to an exact UTF-8 byte length with spaces. */
export function padJsonToExactUtf8Bytes(
  options: Readonly<{
    payload: Readonly<Record<string, unknown>>;
    targetBytes: number;
  }>,
): string {
  const { payload, targetBytes } = options;
  const baseText = JSON.stringify(payload);
  const currentBytes = Buffer.byteLength(baseText, "utf8");
  const paddingBytes = targetBytes - currentBytes;
  if (paddingBytes < 0) {
    throw new Error("Fixture already exceeds target byte size.");
  }
  return `${baseText}${" ".repeat(paddingBytes)}`;
}
