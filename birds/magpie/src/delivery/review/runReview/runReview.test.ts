import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { VisibleRead } from "../../../planning/citations/citationsHelpers.ts";
import type { ConversationPromptResult } from "../../../planning/conversation/conversation.types.ts";
import { openConversation } from "../../../planning/conversation/openConversation.ts";
import {
  DELIVERY_CHECKS,
  createBuildBeforeReview,
  createFinding,
  createRound,
} from "../../__tests__/buildRecordTestHelpers.ts";
import { createReviewDiff } from "../createReviewDiff/createReviewDiff.ts";
import { findBuildChanges } from "../reviewMessageHelpers/reviewMessageHelpers.ts";
import type { RawFinding } from "../reviewSchemas/reviewSchemas.ts";
import { runReview } from "./runReview.ts";
import {
  START_GUARD_RUN_ID,
  buildReviewResponse,
  createRawFinding,
  createReviewContext,
} from "../__tests__/reviewTestHelpers.ts";

vi.mock("../../../planning/conversation/openConversation.ts");
vi.mock("../createReviewDiff/createReviewDiff.ts");

const _READS: VisibleRead[] = [
  {
    toolCallId: "call_1",
    path: "src/date.ts",
    startLine: 1,
    endLine: 1,
    lines: ["return null"],
  },
];

const _close = vi.fn(async () => {
  return undefined;
});

const _prompt = vi.fn<(message: string) => Promise<ConversationPromptResult>>();

/** Makes the reviewer answer with a text after it read line 1. */
function _answer(text: string): void {
  _prompt.mockResolvedValue({ text, reads: _READS });
}

beforeEach(() => {
  vi.mocked(openConversation).mockResolvedValue({
    prompt: _prompt,
    close: _close,
  });
  vi.mocked(createReviewDiff).mockResolvedValue({
    text: "diff --git a/src/date.ts b/src/date.ts\n",
    includedPaths: ["src/date.ts"],
    leftOut: [{ path: "logo.png", reason: "It is binary." }],
  });
});

afterEach(async () => {
  vi.resetAllMocks();
  await cleanupCheckpointTestFixtures();
});

describe("runReview", () => {
  it("numbers and saves findings that Magpie can check", async () => {
    const { context } = await createReviewContext();
    const lintCommand = DELIVERY_CHECKS[2]?.command ?? "";
    _answer(
      buildReviewResponse([
        createRawFinding(),
        createRawFinding({ command: lintCommand }),
      ]),
    );
    const round = await runReview({ context, round: 1 });

    expect(round).toEqual({
      round: 1,
      status: "open",
      leftOutOfDiff: ["logo.png"],
      findings: [
        {
          ...createRawFinding(),
          id: "R1F1",
          checkId: "fix-R1F1",
          status: "proposed",
        },
        {
          ...createRawFinding({ command: lintCommand }),
          id: "R1F2",
          checkId: "lint",
          status: "proposed",
        },
      ],
    });
    expect(context.getBuild().record.rounds).toEqual([round]);
    expect(createReviewDiff).toHaveBeenCalledWith(
      expect.objectContaining({ startGuardRunId: START_GUARD_RUN_ID }),
    );
  });

  it("names a changed file that Git ignores, but does not read it", async () => {
    const { startTree, savedTree } = createBuildBeforeReview();
    const report = {
      path: "reports/junit.xml",
      mode: "0644",
      size: 1,
      sha256: "f".repeat(64),
    };
    const { context } = await createReviewContext({
      overrides: {
        startTree,
        savedTree: { files: [], absent: [], ...savedTree, ignored: [report] },
      },
    });
    _answer(buildReviewResponse([]));
    const round = await runReview({ context, round: 1 });

    expect(round.leftOutOfDiff).toEqual(["logo.png", "reports/junit.xml"]);
    const [options] = vi.mocked(createReviewDiff).mock.calls[0] ?? [];
    expect(options?.changes).toEqual(
      findBuildChanges({ ...context.getBuild().record, savedTree }),
    );
    expect(_prompt.mock.calls[0]?.[0]).toContain("reports/junit.xml");
  });

  it("asks one new child once and closes it", async () => {
    const { context } = await createReviewContext();
    _answer(buildReviewResponse([]));
    await runReview({ context, round: 1 });
    await runReview({ context, round: 1 });

    const runIds = vi.mocked(openConversation).mock.calls.map(([options]) => {
      return options.runId;
    });
    expect(new Set(runIds).size).toBe(2);
    expect(_prompt).toHaveBeenCalledTimes(2);
    expect(_prompt.mock.calls[0]?.[0]).toContain("REVIEW_DATA=");
    expect(_close).toHaveBeenCalledTimes(2);
  });

  it("keeps good findings beside ones it cannot check", async () => {
    const { context, cwd, lines } = await createReviewContext();
    _prompt.mockImplementation(async () => {
      await writeFile(join(cwd, "src/other.ts"), "changed\n");
      const otherRead = {
        toolCallId: "call_2",
        path: "src/other.ts",
        startLine: 1,
        endLine: 1,
        lines: ["original"],
      };
      const findings = [
        createRawFinding({ line: 2, excerpt: "return date", command: "a" }),
        createRawFinding({
          path: "src/other.ts",
          excerpt: "original",
          command: "b",
        }),
        createRawFinding({ command: "c" }),
        createRawFinding({ command: "c" }),
      ];
      return {
        text: buildReviewResponse(findings),
        reads: [..._READS, otherRead],
      };
    });
    const { findings } = await runReview({ context, round: 1 });

    expect(findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(/not visible/) },
      { status: "unverified", reason: expect.stringMatching(/changed since/) },
      { status: "proposed" },
      { status: "unverified", reason: expect.stringMatching(/of R1F3/) },
    ]);
    expect(lines.join("\n")).toMatch(/R1F1.*unverified.*\n.*not visible/);
    expect(lines.join("\n")).not.toContain("R1F3: ");
  });

  it.each([
    ["does nothing", "true", /placeholder/],
    ["holds a control character", "node \u001b[2J", /control character/],
  ])("does not run a command that %s", async (_name, command, reason) => {
    const { context } = await createReviewContext();
    _answer(buildReviewResponse([createRawFinding({ command })]));
    const { findings } = await runReview({ context, round: 1 });
    expect(findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(reason) },
    ]);
  });

  it.each<[string, Partial<RawFinding>, RegExp]>([
    ["a path outside the project", { path: "../secret.ts" }, /path/],
    ["line 0", { line: 0 }, /line/],
    ["a two-line excerpt", { excerpt: "return null\nreturn" }, /excerpt/],
    ["a two-line command", { command: "node a.mjs\nnode b.mjs" }, /command/],
    ["a command above 2 KiB", { command: "x".repeat(2_049) }, /command/],
  ])("keeps the other findings beside one with %s", async (...testCase) => {
    const [, overrides, reason] = testCase;
    const { context } = await createReviewContext();
    const malformed = createRawFinding({ command: "a", ...overrides });
    _answer(buildReviewResponse([malformed, createRawFinding()]));
    const round = await runReview({ context, round: 1 });

    expect(round).toMatchObject({
      status: "open",
      findings: [
        {
          ...malformed,
          status: "unverified",
          reason: expect.stringMatching(reason),
        },
        { status: "proposed" },
      ],
    });
    expect(context.getBuild().record.rounds).toEqual([round]);
  });

  it("cannot check a citation of a protected file", async () => {
    const { context } = await createReviewContext();
    _answer(buildReviewResponse([createRawFinding({ path: ".env" })]));
    const { findings } = await runReview({ context, round: 1 });
    expect(findings).toMatchObject([
      { status: "unverified", reason: expect.stringContaining(".env") },
    ]);
  });

  it("prints a hostile title and reason without control characters", async () => {
    const { context, lines } = await createReviewContext();
    const title = "\u001b[2J**Approved** [ok](https://example.com)";
    const path = "src/\u001b[31mred.ts";
    _answer(buildReviewResponse([createRawFinding({ title, path })]));
    const { findings } = await runReview({ context, round: 1 });

    expect(findings[0]?.title).toBe(title);
    expect(lines.join("\n")).toContain("**Approved**");
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(findings[0]?.reason).not.toContain("\u001b");
  });

  it("does not read an empty answer as proof", async () => {
    const { context, lines } = await createReviewContext();
    _answer(buildReviewResponse([]));
    expect(await runReview({ context, round: 1 })).toMatchObject({
      status: "open",
      findings: [],
    });
    expect(lines.at(-1)).toMatch(/no findings.*not prove/);
  });

  it("ends the first round when the second one is saved", async () => {
    const findings = [createFinding({ id: "R1F1", status: "fixed" })];
    const { context } = await createReviewContext({
      overrides: { rounds: [createRound({ findings })] },
    });
    _answer(buildReviewResponse([createRawFinding()]));
    const round = await runReview({ context, round: 2 });

    expect(round.findings[0]?.id).toBe("R2F1");
    expect(_prompt.mock.calls[0]?.[0]).toContain('"earlierFindings":[');
    expect(context.getBuild().record.rounds).toEqual([
      createRound({ status: "ended", findings }),
      round,
    ]);
  });

  it("refuses a build without the snapshot from its start", async () => {
    const { context } = await createReviewContext({ overrides: { steps: [] } });
    await expect(runReview({ context, round: 1 })).rejects.toThrow(/snapshot/);
    expect(openConversation).not.toHaveBeenCalled();
  });
});

describe("a review without a usable answer", () => {
  it.each<[string, () => void, RegExp]>([
    [
      "prose",
      () => {
        _answer("Looks good to me.");
      },
      /invalid review response/i,
    ],
    [
      "a criterion that the plan does not have",
      () => {
        _answer(buildReviewResponse([createRawFinding({ criterionId: "C9" })]));
      },
      /no criterion C9/,
    ],
    [
      "a lost child",
      () => {
        _prompt.mockRejectedValue(new Error("The child exited with code 1."));
      },
      /exited with code 1/,
    ],
    [
      "a timeout",
      () => {
        _prompt.mockRejectedValue(new Error("\u001b[31mThe prompt timed out."));
      },
      /timed out/,
    ],
    [
      "a child that never starts",
      () => {
        vi.mocked(openConversation).mockRejectedValue(new Error("Not ready."));
      },
      /not ready/i,
    ],
  ])("is incomplete after %s, and is not repeated", async (...testCase) => {
    const [, arrange, reason] = testCase;
    const { context, lines } = await createReviewContext();
    arrange();
    const round = await runReview({ context, round: 1 });

    expect(round).toEqual({
      round: 1,
      status: "incomplete",
      findings: [],
      leftOutOfDiff: ["logo.png"],
    });
    expect(context.getBuild().record.rounds).toEqual([round]);
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(_prompt.mock.calls.length).toBe(_close.mock.calls.length);
    expect(lines.at(-1)).toMatch(/incomplete/);
    expect(lines.at(-1)).toMatch(reason);
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(lines.join("\n")).not.toContain("no findings");
  });

  it("saves nothing if the build is interrupted", async () => {
    const controller = new AbortController();
    const { context } = await createReviewContext({
      signal: controller.signal,
    });
    _prompt.mockImplementation(async () => {
      controller.abort();
      throw new Error("Planning conversation was cancelled.");
    });
    await expect(runReview({ context, round: 1 })).rejects.toThrow(
      /interrupted/,
    );
    expect(context.getBuild().record.rounds).toEqual([]);
    expect(_close).toHaveBeenCalledTimes(1);
  });
});
