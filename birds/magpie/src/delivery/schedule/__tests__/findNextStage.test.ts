import { describe, expect, it } from "vitest";
import {
  DELIVERY_CHECKS,
  GUARD_RUN_ID,
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createStep,
  createTreeState,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type {
  BuildRecord,
  FindingStatus,
  RoundRecord,
  TaskRecord,
} from "../../records/delivery.types.ts";
import { findNextStage } from "../findNextStage.ts";
import type { Stage } from "../schedule.types.ts";

const startRows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });
const passingRows = createRows({ dates: 0, types: 0, lint: 0, slow: 1 });

const pendingUndo = {
  findingId: "R1F2",
  guardRunId: GUARD_RUN_ID,
  before: createTreeState(),
  after: createTreeState(),
};

/** Creates a started build whose two tasks have the given statuses. */
function _createBuildWithTasks(
  ...statuses: ReadonlyArray<TaskRecord["status"]>
): BuildRecord {
  const build = createBuild({ startRows });
  return {
    ...build,
    tasks: build.tasks.map((task, index) => {
      return { ...task, status: statuses[index] ?? "pending" };
    }),
  };
}

/** Creates a round whose findings have the given statuses in order. */
function _createRoundWithFindings(
  overrides: Readonly<Partial<RoundRecord>>,
  ...statuses: readonly FindingStatus[]
): RoundRecord {
  const round = overrides.round ?? 1;
  return createRound({
    ...overrides,
    findings: statuses.map((status, index) => {
      return createFinding({ id: `R${round}F${index + 1}`, status });
    }),
  });
}

/** Creates a build that has finished its tasks and holds these rounds. */
function _createBuildWithRounds(...rounds: RoundRecord[]): BuildRecord {
  return createBuildBeforeReview({ rounds });
}

const endedFirstRound = _createRoundWithFindings(
  { status: "ended" },
  "fixed",
  "open",
);
const endedSecondRound = _createRoundWithFindings(
  { round: 2, status: "ended" },
  "unverified",
);
const reviewedBuild = _createBuildWithRounds(endedFirstRound, endedSecondRound);
const finishedBuild: BuildRecord = {
  ...reviewedBuild,
  finalRows: [...passingRows, { id: "fix-R1F1", exitCode: 0 }],
};

describe("findNextStage", () => {
  it.each<[string, BuildRecord, Stage]>([
    ["a new build", createBuild(), { kind: "start" }],
    [
      "a started build",
      _createBuildWithTasks("pending", "pending"),
      { kind: "task", taskIndex: 0 },
    ],
    [
      "a first task that still needs its measured checks",
      _createBuildWithTasks("built", "pending"),
      { kind: "measure-task", taskIndex: 0 },
    ],
    [
      "a finished first task",
      _createBuildWithTasks("done", "pending"),
      { kind: "task", taskIndex: 1 },
    ],
    [
      "a second task that still needs its measured checks",
      _createBuildWithTasks("done", "built"),
      { kind: "measure-task", taskIndex: 1 },
    ],
    [
      "finished tasks",
      createBuildBeforeReview({ postTaskRows: undefined }),
      { kind: "post-task-run" },
    ],
    [
      "a finished post-task run",
      createBuildBeforeReview(),
      { kind: "review", round: 1 },
    ],
    [
      "a review with findings to reproduce",
      _createBuildWithRounds(
        _createRoundWithFindings({}, "reproduced", "unverified", "proposed"),
      ),
      { kind: "reproduce", round: 1, findingId: "R1F3" },
    ],
    [
      "a review whose reproductions are done",
      _createBuildWithRounds(
        _createRoundWithFindings({}, "unverified", "reproduced", "reproduced"),
      ),
      { kind: "fix", round: 1, findingId: "R1F2" },
    ],
    [
      "a kept fix with another one to do",
      _createBuildWithRounds(
        _createRoundWithFindings({}, "fixed", "open", "reproduced"),
      ),
      { kind: "fix", round: 1, findingId: "R1F3" },
    ],
    [
      "a settled first round that kept a fix",
      _createBuildWithRounds(_createRoundWithFindings({}, "fixed", "open")),
      { kind: "review", round: 2 },
    ],
    [
      "an ended first round that kept a fix",
      _createBuildWithRounds(endedFirstRound),
      { kind: "review", round: 2 },
    ],
    [
      "a second review with findings to reproduce",
      _createBuildWithRounds(
        endedFirstRound,
        _createRoundWithFindings({ round: 2 }, "proposed"),
      ),
      { kind: "reproduce", round: 2, findingId: "R2F1" },
    ],
    [
      "a second round with a fix to do",
      _createBuildWithRounds(
        endedFirstRound,
        _createRoundWithFindings({ round: 2 }, "reproduced"),
      ),
      { kind: "fix", round: 2, findingId: "R2F1" },
    ],
    [
      "a loop that ended early despite a kept fix",
      _createBuildWithRounds({ ...endedFirstRound, endReason: "Budget." }),
      { kind: "final-run" },
    ],
    [
      "an incomplete review",
      _createBuildWithRounds(createRound({ status: "incomplete" })),
      { kind: "final-run" },
    ],
    ["two ended rounds", reviewedBuild, { kind: "final-run" }],
    ["a finished final run", finishedBuild, { kind: "handoff" }],
    [
      "a ready build",
      { ...finishedBuild, state: "ready", handoffSha256: "a".repeat(64) },
      { kind: "handoff" },
    ],
    [
      "a ready build whose final rows were dropped with its accepted changes",
      { ...finishedBuild, state: "ready", finalRows: undefined },
      { kind: "final-run" },
    ],
    [
      "a published build",
      {
        ...finishedBuild,
        state: "published",
        pullRequestUrl: "https://github.com/acme/demo/pull/1",
      },
      { kind: "done" },
    ],
  ])("continues %s", (_name, build, stage) => {
    expect(findNextStage(build)).toEqual(stage);
  });

  it("finishes an interrupted undo before anything else", () => {
    const interruptedBuilds = [
      createBuild({ pendingUndo }),
      { ..._createBuildWithTasks("pending", "pending"), pendingUndo },
      { ...reviewedBuild, pendingUndo },
      { ...finishedBuild, pendingUndo },
    ];
    interruptedBuilds.forEach((build) => {
      expect(findNextStage(build)).toEqual({ kind: "undo", findingId: "R1F2" });
    });
  });

  it("does no more work for a build that a person closed", () => {
    const closedBuilds = [
      createBuild({ state: "closed" }),
      createBuildBeforeReview({ state: "closed", pendingUndo }),
    ];
    closedBuilds.forEach((build) => {
      expect(findNextStage(build)).toEqual({ kind: "done" });
    });
  });

  describe("after a person accepted changed files", () => {
    const acceptedAt = "2026-12-24T10:00:00.000Z";
    const handEdits: BuildRecord["handEdits"] = [
      { acceptedAt, source: "hand", changes: [] },
    ];
    const rerun = createStep({
      stepNumber: 9,
      label: "rerun after accepted changes",
      startedAt: acceptedAt,
    });

    it.each<[string, BuildRecord, Stage]>([
      [
        "every check before a task",
        _createBuildWithTasks("done", "pending"),
        { kind: "rerun" },
      ],
      [
        "every check before a review",
        createBuildBeforeReview(),
        { kind: "rerun" },
      ],
      ["only the starting run", createBuild(), { kind: "start" }],
      [
        "only the post-task run",
        createBuildBeforeReview({ postTaskRows: undefined }),
        { kind: "post-task-run" },
      ],
      ["only the final run", reviewedBuild, { kind: "final-run" }],
      [
        "nothing for a plan without checks",
        {
          ..._createBuildWithTasks("done", "pending"),
          checks: [],
          startRows: [],
        },
        { kind: "task", taskIndex: 1 },
      ],
    ])("runs %s", (_name, build, stage) => {
      expect(findNextStage({ ...build, handEdits })).toEqual(stage);
    });

    it("goes on once a full run started after the last acceptance", () => {
      const build = { ..._createBuildWithTasks("done", "pending"), handEdits };
      const labels = ["rerun after accepted changes", "starting run"];
      labels.forEach((label) => {
        const steps = [{ ...rerun, label }];
        expect(findNextStage({ ...build, steps })).toEqual({
          kind: "task",
          taskIndex: 1,
        });
      });
      [
        { ...rerun, outcome: "stopped" as const },
        { ...rerun, startedAt: "2026-12-24T09:59:59.999Z" },
        { ...rerun, label: "measure T1" },
      ].forEach((step) => {
        expect(findNextStage({ ...build, steps: [step] })).toEqual({
          kind: "rerun",
        });
      });
    });
  });

  it("repeats a starting run that has no exit code for some check", () => {
    const incompleteRows = [
      startRows.slice(0, 3),
      [...startRows.slice(0, 3), { id: "slow", failureKind: "timeout" }],
    ] satisfies Array<BuildRecord["startRows"]>;
    incompleteRows.forEach((rows) => {
      expect(findNextStage(createBuild({ startRows: rows }))).toEqual({
        kind: "start",
      });
    });
  });

  it("repeats a full run whose required check does not pass", () => {
    const failingRows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });
    expect(
      findNextStage(createBuildBeforeReview({ postTaskRows: failingRows })),
    ).toEqual({ kind: "post-task-run" });
    expect(
      findNextStage({
        ...reviewedBuild,
        finalRows: [...failingRows, { id: "fix-R1F1", exitCode: 0 }],
      }),
    ).toEqual({ kind: "final-run" });
    expect(findNextStage({ ...reviewedBuild, finalRows: passingRows })).toEqual(
      { kind: "final-run" },
    );
  });

  it("does not repeat the post-task run once a fix repairs `slow`", () => {
    const finding = createFinding({
      id: "R1F1",
      checkId: "slow",
      command: DELIVERY_CHECKS[3]?.command,
      status: "fixed",
    });
    const build = _createBuildWithRounds(createRound({ findings: [finding] }));
    expect(findNextStage(build)).toEqual({ kind: "review", round: 2 });
  });

  it("treats an empty saved run as finished when there are no checks", () => {
    const build = createBuildBeforeReview({
      checks: [],
      startRows: [],
      postTaskRows: undefined,
      rounds: [],
    });
    expect(findNextStage(build)).toEqual({ kind: "post-task-run" });
    expect(findNextStage({ ...build, postTaskRows: [] })).toEqual({
      kind: "review",
      round: 1,
    });
    expect(
      findNextStage({
        ...build,
        postTaskRows: [],
        rounds: [createRound({ status: "ended" })],
        finalRows: [],
      }),
    ).toEqual({ kind: "handoff" });
  });
});
