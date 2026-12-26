import { describe, expect, it } from "vitest";
import {
  GUARD_RUN_ID,
  createFinding,
  createRound,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import {
  MAX_BODY_LENGTH,
  buildBranchName,
  buildHandoffBody,
  buildHandoffTitle,
} from "./handoffTextHelpers.ts";
import { createTextRedactor } from "../quoteTextHelpers/quoteTextHelpers.ts";
import {
  createHandoffDraft,
  createReviewedBuild,
  type HandoffDraft,
} from "../__tests__/handoffTestHelpers.ts";

const _HOSTILE_TITLE = "@everyone <b>x</b> | [a](http://b)";

/** Builds the description of a build with the example's folders. */
function _buildBody(
  options: Readonly<{
    build?: Partial<BuildRecord>;
    draft?: HandoffDraft;
    draftReasons?: string[];
    /** Files of the commit. By default every file that a test names. */
    commitPaths?: string[];
  }>,
): string {
  const build = createReviewedBuild(options.build);
  return buildHandoffBody({
    build,
    draft: options.draft ?? createHandoffDraft({ hasManualStep: true }),
    draftReasons: options.draftReasons ?? [],
    commitPaths: options.commitPaths ?? ["src/hand.ts", "src/extra.ts"],
    redact: createTextRedactor({
      workspace: "/home/me/work/dates",
      birdHome: "/home/me/.magpie",
      home: "/home/me",
      recordIds: [build.buildId, build.planId, GUARD_RUN_ID],
    }),
  });
}

/** Creates an ended round with the given findings. */
function _createEndedRound(
  findings: Array<ReturnType<typeof createFinding>>,
): ReturnType<typeof createRound> {
  return createRound({ status: "ended", endReason: "It ended.", findings });
}

describe("buildHandoffTitle", () => {
  it.each([
    ["Refuse impossible dates.", "Refuse impossible dates."],
    ["Two\nlines   here", "Two lines here"],
    [`${"word ".repeat(20)}end`, `${"word ".repeat(13)}word`],
    ["x".repeat(100), "x".repeat(72)],
    ["😀".repeat(100), "😀".repeat(72)],
    ["Fix /home/me/a\u202e", "Fix ~/a\\u{202e}"],
  ])("turns %j into one short line", (goal, title) => {
    const redact = createTextRedactor({
      workspace: "/work",
      birdHome: "/m",
      home: "/home/me",
      recordIds: [],
    });
    expect(buildHandoffTitle({ goal, redact })).toBe(title);
  });
});

describe("buildBranchName", () => {
  const _buildId = "0123456789abcdef".repeat(2);

  it.each([
    ["Refuse impossible dates.", "refuse-impossible-dates"],
    ["Évite les DATES", "evite-les-dates"],
    ["😀🎉", "change"],
    ["../..;rm -rf", "rm-rf"],
    [`${"a".repeat(39)} b`, "a".repeat(39)],
    ["c".repeat(80), "c".repeat(40)],
  ])("names the branch for %j", (goal, slug) => {
    expect(buildBranchName({ goal, buildId: _buildId })).toBe(
      `magpie/${slug}-01234567`,
    );
  });
});

describe("buildHandoffBody", () => {
  it("quotes hostile text and puts open problems first", () => {
    const body = _buildBody({
      build: {
        rounds: [
          _createEndedRound([
            createFinding({
              id: "R1F1",
              status: "open",
              title: _HOSTILE_TITLE,
            }),
          ]),
        ],
      },
      draftReasons: ["A finding is still open: R1F1."],
    });
    expect(body).toContain(`\`${_HOSTILE_TITLE}\``);
    expect(body).not.toMatch(/(^|[^\\`])@everyone/);
    expect(body).toContain("node --test test/R1F1.test.ts");
    const order = ["## Open problems", "## Why this is a draft", "## Criteria"];
    const positions = order.map((heading) => {
      return body.indexOf(heading);
    });
    expect(positions[0]).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual(
      positions.toSorted((left, right) => {
        return left - right;
      }),
    );
  });

  it("shows no private path, ID, or declared command", () => {
    const build = createReviewedBuild();
    const [declaredCheck] = build.checks;
    const secret = `/home/me/.magpie/guards/run-${GUARD_RUN_ID}/x ${build.buildId} ${build.planId} /home/me/work/dates/src/date.ts`;
    const body = _buildBody({
      build: {
        rounds: [
          _createEndedRound([
            createFinding({
              id: "R1F1",
              status: "open",
              checkId: "dates",
              command: declaredCheck?.command,
              observed: secret,
              reason: secret,
            }),
            createFinding({ id: "R1F2", status: "unverified", path: secret }),
          ]),
        ],
      },
    });
    [
      "/home/me",
      GUARD_RUN_ID,
      build.buildId,
      build.planId,
      ...build.checks.map((check) => {
        return check.command;
      }),
    ].forEach((hidden) => {
      expect(body).not.toContain(hidden);
    });
    expect(body).toContain("Check: `dates`");
    expect(body).toContain("src/date.ts");
  });

  it("has one row per check or manual step of a criterion", () => {
    const rows = _buildBody({})
      .split("\n")
      .filter((line) => {
        return /^\| C\d/.test(line);
      });
    // T1 and T2 both link `dates` to C1.
    expect(rows).toEqual([
      "| C1: `February 30 is refused.` | Check `dates` | Verified |",
      "| C1 | Check `types` | Verified |",
      "| C2: `The message names the date.` | By hand: `Read the message.` Expected: `It names the date.` | Not verified |",
    ]);
  });

  it("shows assumptions, unverified findings, and unplanned files", () => {
    const build = createReviewedBuild();
    const [firstTask, ...otherTasks] = build.tasks;
    const body = _buildBody({
      draft: {
        ...createHandoffDraft(),
        assumptions: [
          {
            questionId: "Q1",
            kind: "approach",
            prompt: "Which parser?",
            optionId: "A",
            label: "The old one",
            consequences: "Nothing moves.",
            source: "defaulted",
            reason: "Nobody answered.",
            changeCondition: "If it is slow.",
          },
        ],
      },
      build: {
        rounds: [
          _createEndedRound([
            createFinding({ id: "R1F1", status: "unverified", reason: "No." }),
          ]),
        ],
        handEdits: [
          {
            acceptedAt: "2026-12-24T09:00:00.000Z",
            source: "hand",
            changes: [{ path: "src/hand.ts", change: "changed" }],
          },
        ],
        tasks:
          firstTask === undefined
            ? []
            : [{ ...firstTask, outsidePlan: ["src/extra.ts"] }, ...otherTasks],
      },
    });
    expect(body).toMatch(
      /## Assumptions[^#]*Which parser\?[^#]*The old one[^#]*Nobody answered[^#]*If it is slow/,
    );
    expect(body).toMatch(/## Findings that[^#]*R1F1/);
    expect(body).toMatch(/## Files edited by hand[^#]*src\/hand\.ts/);
    expect(body).toMatch(/## Files outside the plan[^#]*src\/extra\.ts/);
    expect(body).not.toContain("## Open problems");
    expect(body).not.toContain("## Why this is a draft");
  });

  it("names files that a fix changed outside of every task's plan", () => {
    const { steps } = createReviewedBuild();
    const createFixStep = (stepNumber: number, path: string) => {
      return createStep({
        stepNumber,
        label: `fix R1F${stepNumber}`,
        kind: "model",
        outcome: "verified",
        changes: [
          { path, change: "changed" },
          { path: "src/date.ts", change: "changed" },
        ],
      });
    };
    const body = _buildBody({
      build: {
        steps: [
          ...steps,
          createFixStep(6, "package.json"),
          // This fix was undone, so the commit does not hold its file.
          createFixStep(7, "src/undone.ts"),
        ],
      },
      commitPaths: ["package.json", "src/date.ts"],
    });
    const section = body.slice(body.indexOf("## Files outside the plan"));
    expect(section).toBe("## Files outside the plan\n\n- `package.json`\n");
  });

  it("names no file that the commit does not hold", () => {
    const [firstTask, ...otherTasks] = createReviewedBuild().tasks;
    const body = _buildBody({
      build: {
        handEdits: [
          {
            acceptedAt: "2026-12-24T09:00:00.000Z",
            source: "hand",
            changes: [{ path: "private-notes.md", change: "added" }],
          },
        ],
        tasks:
          firstTask === undefined
            ? []
            : [{ ...firstTask, outsidePlan: ["scratch.js"] }, ...otherTasks],
      },
      commitPaths: ["src/date.ts"],
    });
    expect(body).not.toMatch(/private-notes|scratch|## Files/);
  });

  it("stays below GitHub's limit and says so", () => {
    const findings = ["R1F1", "R1F2", "R1F3", "R1F4"].map((id) => {
      const text = "x".repeat(8_000);
      return createFinding({
        id,
        status: "open",
        title: text,
        expected: text,
        observed: text,
      });
    });
    const body = _buildBody({
      build: { rounds: [_createEndedRound(findings)] },
    });
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
    expect(body).toMatch(/left out, because it is too long\.\n$/);
  });
});
