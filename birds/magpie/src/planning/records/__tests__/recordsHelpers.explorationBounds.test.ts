import { describe, expect, it } from "vitest";
import { parseExploration } from "../recordsHelpers.ts";
import {
  MAX_OPTION_LABEL_CHARS,
  MAX_PLANNING_RESPONSE_BYTES,
  MAX_PROSE_BYTES,
} from "../recordsPathHelpers.ts";
import {
  createExplorationPayload,
  createFinding,
  createQuestion,
  padJsonToExactUtf8Bytes,
} from "./recordsTestHelpers.ts";

describe("parseExploration depth and byte bounds", () => {
  it("full needs an approach", () => {
    const validFull = parseExploration({
      text: JSON.stringify(createExplorationPayload()),
      depth: "full",
    });
    expect(validFull.questions[0]?.kind).toBe("approach");

    expect(() => {
      parseExploration({
        text: JSON.stringify(createExplorationPayload({ questions: [] })),
        depth: "full",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            questions: [createQuestion({ id: "Q1", kind: "clarification" })],
          }),
        ),
        depth: "full",
      });
    }).toThrow();

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            questions: [
              createQuestion({ id: "Q1", kind: "approach" }),
              createQuestion({ id: "Q2", kind: "approach" }),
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
        createExplorationPayload({
          questions: [
            createQuestion({ id: "Q1", kind: "approach" }),
            createQuestion({ id: "Q2", kind: "clarification" }),
            createQuestion({ id: "Q3", kind: "clarification" }),
          ],
        }),
      ),
      depth: "full",
    });
    expect(fullThree.questions).toHaveLength(3);

    const standardZero = parseExploration({
      text: JSON.stringify(createExplorationPayload({ questions: [] })),
      depth: "standard",
    });
    expect(standardZero.questions).toHaveLength(0);

    const standardThree = parseExploration({
      text: JSON.stringify(
        createExplorationPayload({
          questions: [
            createQuestion({ id: "Q1", kind: "clarification" }),
            createQuestion({ id: "Q2", kind: "clarification" }),
            createQuestion({ id: "Q3", kind: "clarification" }),
          ],
        }),
      ),
      depth: "standard",
    });
    expect(standardThree.questions).toHaveLength(3);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            questions: [createQuestion({ id: "Q1", kind: "approach" })],
          }),
        ),
        depth: "standard",
      });
    }).toThrow();
  });

  it("enforces exact 64 KiB response, 2 KiB prose, and 120 char label limits including multibyte text", () => {
    const multibytePayload = createExplorationPayload({
      findings: [createFinding({ observation: "é".repeat(100) })],
    });
    const exact64KiB = padJsonToExactUtf8Bytes({
      payload: multibytePayload,
      targetBytes: MAX_PLANNING_RESPONSE_BYTES,
    });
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
          createExplorationPayload({
            findings: [createFinding({ observation: exact2KiBTwoByte })],
            questions: [createQuestion({ prompt: exact2KiBFourByte })],
          }),
        ),
        depth: "full",
      }).findings[0]?.observation,
    ).toBe(exact2KiBTwoByte);

    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            findings: [createFinding({ observation: `${exact2KiBTwoByte}a` })],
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
          createExplorationPayload({
            questions: [
              createQuestion({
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
          createExplorationPayload({
            questions: [
              createQuestion({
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
    const validText = JSON.stringify(createExplorationPayload());
    expect(() => {
      parseExploration({ text: `${validText}\nDone.`, depth: "full" });
    }).toThrow();
    expect(() => {
      parseExploration({ text: `Result: ${validText}`, depth: "full" });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(createExplorationPayload({ approved: true })),
        depth: "full",
      });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(createExplorationPayload({ version: 2 })),
        depth: "full",
      });
    }).toThrow();
    expect(() => {
      parseExploration({
        text: JSON.stringify(
          createExplorationPayload({
            findings: [createFinding({ command: "pnpm test" })],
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

    const duplicateKeyJson = `{"version":1,"version":1,"findings":[${JSON.stringify(createFinding())}],"questions":[]}`;
    expect(() => {
      parseExploration({ text: duplicateKeyJson, depth: "standard" });
    }).toThrow();

    const protoKeyJson = `{"version":1,"__proto__":{"polluted":true},"findings":[${JSON.stringify(createFinding())}],"questions":[]}`;
    expect(() => {
      parseExploration({ text: protoKeyJson, depth: "standard" });
    }).toThrow();

    const jsonLikeValue = parseExploration({
      text: JSON.stringify(
        createExplorationPayload({
          findings: [
            createFinding({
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
});
