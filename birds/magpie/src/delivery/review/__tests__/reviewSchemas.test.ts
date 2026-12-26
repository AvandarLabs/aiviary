import { describe, expect, it } from "vitest";
import { parseReviewResponse, type RawFinding } from "../reviewSchemas.ts";

const _FINDING: RawFinding = {
  title: "February 30 is accepted",
  criterionId: "C1",
  path: "src/date.ts",
  line: 1,
  excerpt: "return null",
  expected: "An invalid date is refused.",
  observed: "It returns null.",
  command: "node test/february.mjs",
};

/** Builds the text of a review response. */
function _buildResponse(
  options: Readonly<{
    findings: readonly unknown[];
    extra?: Readonly<Record<string, unknown>>;
  }>,
): string {
  const { findings, extra = {} } = options;
  return JSON.stringify({ version: 1, findings, ...extra });
}

describe("parseReviewResponse", () => {
  it.each([0, 4])("accepts %i findings", (count) => {
    const findings = Array.from({ length: count }, () => {
      return _FINDING;
    });
    expect(parseReviewResponse(_buildResponse({ findings }))).toEqual({
      findings,
    });
  });

  it("accepts a finding without a criterion", () => {
    const { criterionId: _criterionId, ...finding } = _FINDING;
    expect(
      parseReviewResponse(_buildResponse({ findings: [finding] })),
    ).toEqual({
      findings: [finding],
    });
  });

  it.each<[string, Partial<RawFinding>]>([
    ["a path outside the project", { path: "../secret.ts" }],
    ["an absolute path", { path: "/project/src/date.ts" }],
    ["line 0", { line: 0 }],
    ["half a line", { line: 1.5 }],
    ["a two-line excerpt", { excerpt: "return null\nreturn date" }],
    ["an empty excerpt", { excerpt: "" }],
    ["an excerpt above 2 KiB", { excerpt: "x".repeat(2_049) }],
    ["a two-line command", { command: "node a.mjs\nnode b.mjs" }],
    ["an empty command", { command: "" }],
    ["a command above 2 KiB", { command: "x".repeat(2_049) }],
  ])("leaves %s to the check of that finding", (_name, overrides) => {
    const findings = [{ ..._FINDING, ...overrides }, _FINDING];
    expect(parseReviewResponse(_buildResponse({ findings }))).toEqual({
      findings,
    });
  });

  it.each<[string, string]>([
    [
      "five findings",
      _buildResponse({ findings: new Array(5).fill(_FINDING) }),
    ],
    [
      "an extra key",
      _buildResponse({ findings: [], extra: { summary: "Looks good." } }),
    ],
    [
      "an extra key in a finding",
      _buildResponse({ findings: [{ ..._FINDING, status: "reproduced" }] }),
    ],
    [
      "an unknown criterion",
      _buildResponse({ findings: [{ ..._FINDING, criterionId: "C99" }] }),
    ],
    [
      "a blank title",
      _buildResponse({ findings: [{ ..._FINDING, title: " " }] }),
    ],
    [
      "a finding without a line",
      _buildResponse({ findings: [{ ..._FINDING, line: undefined }] }),
    ],
    [
      "a text above 2 KiB",
      _buildResponse({
        findings: [{ ..._FINDING, observed: "x".repeat(2_049) }],
      }),
    ],
    ["another version", JSON.stringify({ version: 2, findings: [] })],
    ["trailing prose", `${_buildResponse({ findings: [] })}\nThat is all.`],
    [
      "a Markdown fence",
      `\`\`\`json\n${_buildResponse({ findings: [] })}\n\`\`\``,
    ],
    ["prose only", "The change looks good to me."],
    ["a repeated key", '{"version":1,"findings":[],"findings":[]}'],
  ])("refuses %s", (_name, text) => {
    expect(() => {
      return parseReviewResponse(text);
    }).toThrow(/invalid review response/i);
  });
});
