import { describe, expect, it } from "vitest";
import type { Draft } from "../../../planning/records/records.types.ts";
import {
  DELIVERY_TASKS,
  GUARD_RUN_ID,
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
} from "../../__tests__/buildRecordTestHelpers.ts";
import { buildResumeFix } from "../../../guards/bindGuards/buildHooksHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import type { DeliveryResult } from "../report.types.ts";
import {
  formatReportForTerminal,
  formatStopForTerminal,
} from "../reportFormatHelpers.ts";
import {
  createDeliveryResult,
  createInterruptedRecord,
  formatResultAsJson,
} from "../reportHelpers.ts";

const _BIRD_HOME = "/home/me/.magpie";

/** Requires that a text cannot move the cursor, recolor, or reorder. */
function _expectNoControls(text: string): void {
  ["\u001b", "\u009b", "\u202e"].forEach((character) => {
    expect(text).not.toContain(character);
  });
}

/** Creates the result of a build of the shared example. */
function _createResult(
  options: Readonly<{ record: BuildRecord; goal?: string }>,
): DeliveryResult {
  const { record, goal = "Refuse impossible dates." } = options;
  const draft = {
    spec: {
      goal,
      criteria: [
        { id: "C1", statement: "February 30 is refused." },
        { id: "C2", statement: "The message names the date." },
      ],
      exclusions: ["Do not add time zones."],
    },
    plan: { tasks: DELIVERY_TASKS },
  } as unknown as Draft;
  return createDeliveryResult({ birdHome: _BIRD_HOME, record, draft });
}

describe("createDeliveryResult", () => {
  it("reports tasks, criteria, checks, and directories", () => {
    const finalRows = createRows({ dates: 0, types: 0, lint: 0, slow: 1 });
    const record = createBuildBeforeReview({ state: "ready", finalRows });
    const { report, ...result } = _createResult({ record });

    expect(result).toEqual({
      version: 1,
      buildId: record.buildId,
      planId: record.planId,
      state: "ready",
      nextCommand: `magpie --magpie-build --resume ${record.buildId}`,
    });
    expect(report).toMatchObject({
      goal: "Refuse impossible dates.",
      tasks: record.tasks,
      criteria: [
        { criterionId: "C1", isVerified: true },
        { criterionId: "C2", isVerified: false },
      ],
      findings: [],
      handEdits: [],
      directories: [
        `${_BIRD_HOME}/builds/${record.buildId}`,
        `${_BIRD_HOME}/guards/run-${GUARD_RUN_ID}`,
      ],
    });
    expect(report.checks).toContainEqual({
      id: "slow",
      command: "node --test test/slow.test.ts",
      start: { id: "slow", exitCode: 1 },
      final: { id: "slow", exitCode: 1 },
    });
  });

  it.each([
    ["running", false],
    ["stopped", true],
    ["ready", true],
    ["closed", false],
  ] as const)("says whether a %s build can go on: %s", (state, canGoOn) => {
    const { nextCommand } = _createResult({ record: createBuild({ state }) });
    expect(nextCommand !== undefined).toBe(canGoOn);
  });

  it("keeps terminal controls out of the JSON without changing it", () => {
    const goal = "Red \u001b[31m, \u009b31m, \u202ereversed, and é.";
    const result = _createResult({ record: createBuild(), goal });
    const json = formatResultAsJson(result);

    _expectNoControls(json);
    expect(json).toContain("é");
    expect(JSON.parse(json)).toEqual(result);
  });
});

describe("createInterruptedRecord", () => {
  it("turns a running record without a process into a stopped one", () => {
    const record = createInterruptedRecord(
      createBuildBeforeReview({ postTaskRows: undefined }),
    );
    expect(record).toMatchObject({
      state: "stopped",
      stop: {
        stage: "post-task run",
        reason: expect.stringContaining("ended without saving"),
        fix: expect.stringContaining(`--resume ${record.buildId}`),
      },
    });
  });
});

describe("formatReportForTerminal", () => {
  it("says how each review round went", () => {
    const result = _createResult({
      record: createBuildBeforeReview({
        rounds: [
          createRound({ status: "ended" }),
          createRound({
            round: 2,
            status: "incomplete",
            endReason: "The review ended without a usable answer.",
          }),
        ],
      }),
    });
    expect(result.report.reviewRounds).toEqual([
      { round: 1, status: "ended", endReason: undefined },
      {
        round: 2,
        status: "incomplete",
        endReason: "The review ended without a usable answer.",
      },
    ]);
    expect(formatReportForTerminal(result)).toContain(
      "Review:\n  Round 1: ended\n  Round 2: incomplete. The review ended without a usable answer.\n",
    );
  });

  it("lists manual steps, but not the advice to only resume", () => {
    const stop = { stage: "undo R1F1", reason: "It failed.", failingIds: [] };
    const record = createBuildBeforeReview({ state: "stopped" });
    const resumeFix = buildResumeFix(record);
    const format = (fix: string): string => {
      return formatReportForTerminal(
        _createResult({ record: { ...record, stop: { ...stop, fix } } }),
      );
    };
    expect(format(`Put back src/date.ts.\n${resumeFix}`)).toContain(
      `Stopped at undo R1F1: It failed.\n  Put back src/date.ts.\n  ${resumeFix}\n`,
    );
    expect(format(resumeFix)).not.toContain(resumeFix);
  });

  it("lists findings, and why one could not be shown", () => {
    const findings = [
      createFinding({
        id: "R1F1",
        status: "open",
        title: "\u001b[2JLeap **years**",
        path: "src/\u202edate.ts",
      }),
      createFinding({
        id: "R1F2",
        status: "unverified",
        reason: "The command succeeded.",
      }),
    ];
    const text = formatReportForTerminal(
      _createResult({
        record: createBuildBeforeReview({
          rounds: [createRound({ findings })],
        }),
      }),
    );
    _expectNoControls(text);
    expect(text).toMatch(/^Findings:\n {2}R1F1: open: .*Leap \*\*years\*\*/m);
    expect(text).toContain(
      "  R1F2: unverified: Problem R1F2 (src/date.ts:1)\n    Reason: The command succeeded.\n",
    );
  });

  it("names what was and was not verified", () => {
    const record = createBuildBeforeReview({
      state: "stopped",
      stop: {
        stage: "T2",
        reason: "Checks failed: dates \\x1b.",
        fix: "Resume it.",
        failingIds: ["dates"],
      },
    });
    const [firstTask, secondTask] = record.tasks;
    if (firstTask === undefined || secondTask === undefined) {
      throw new Error("The example has two tasks.");
    }
    record.handEdits = (["hand", "unknown"] as const).map((source) => {
      return {
        acceptedAt: "2026-12-24T10:00:00.000Z",
        source,
        changes: [{ path: `src/${source}\u202e.ts`, change: "changed" }],
      };
    });
    firstTask.outsidePlan = ["notes\u202e.md"];
    secondTask.changedPaths = [];
    const text = formatReportForTerminal(
      _createResult({ record, goal: "Goal \u001b[31m" }),
    );

    expect(text).toContain("Goal: Goal \\x1b[31m");
    expect(text).toContain("Outside the plan: notes\\u202e.md");
    expect(text).toContain("Edited by hand: src/hand\\u202e.ts");
    expect(text).toContain("From an unknown source: src/unknown\\u202e.ts");
    expect(text).toMatch(/T2: done, checks passed, no files changed/);
    expect(text).toMatch(/C1: not verified/);
    expect(text).toMatch(/dates: exit 1 at the start/);
    // The reason was escaped when it was saved.
    expect(text).toContain(
      "Stopped at T2: Checks failed: dates \\x1b.\n  Failing checks: dates\n",
    );
    _expectNoControls(text);
  });
});

describe("formatStopForTerminal", () => {
  it("never names the snapshot of another step", () => {
    const stop = { stage: "T2", reason: "Lost.", fix: "", failingIds: [] };
    const options = {
      birdHome: _BIRD_HOME,
      record: createBuildBeforeReview(),
      stop,
    };

    const text = formatStopForTerminal(options);
    expect(text).toContain("Snapshot: none is known for this stop.");
    expect(text).not.toContain(GUARD_RUN_ID);
    const guardRunId = "e".repeat(32);
    expect(formatStopForTerminal({ ...options, guardRunId })).toContain(
      `Snapshot: ${_BIRD_HOME}/guards/run-${guardRunId}`,
    );
  });
});
