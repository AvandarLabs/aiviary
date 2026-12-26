import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { FindingRecord } from "../records/delivery.types.ts";
import { LOOP_END_REASONS } from "../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import {
  EMPTY_REVIEW,
  readBuildStatus,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  BUILD_TURNS,
  BUILT_SOURCE,
  TYPES_SOURCE,
  createBugFinding,
  createReviewTurns,
  createRoundsProject,
  createSourceTurns,
  expectSettled,
  findPrompts,
  readRecord,
} from "./cliRoundsTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _CLAIM = createTextReplyStep("The problem is gone.");

const _MAX_UNCHANGED_TURNS = 20;

/** Lists the status of each finding, in order. */
function _listStatuses(
  findings: ReadonlyArray<Readonly<FindingRecord>>,
): string[] {
  return findings.map((finding) => {
    return finding.status;
  });
}

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

describe("a fix whose checks write a file", () => {
  it("is undone together with that file", async () => {
    const project = await createRoundsProject({
      tracked: _fixtures,
      extraChecks: [{ id: "snap", command: "node ../snap.cjs" }],
      files: {
        "../snap.cjs": `const { readFileSync, writeFileSync } = require("node:fs");
if (readFileSync("src/date.ts", "utf8").includes("snapshot")) {
  writeFileSync("test/date.snap", "written by a check\\n");
}
`,
      },
    });
    const { project: folder } = project.fixture;
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...BUILD_TURNS,
        ...createReviewTurns([createBugFinding({ bug: "bug one" })]),
        ...createSourceTurns("fixed\nsnapshot\nbug two\n"),
        _CLAIM,
        _CLAIM,
      ],
    });
    const { buildId, report } = readDeliveryResult(run);

    expect(report.findings).toMatchObject([
      {
        status: "open",
        reason: expect.stringMatching(/Files changed while its checks ran/),
      },
    ]);
    expect(await readFile(join(folder, "src/date.ts"), "utf8")).toBe(
      BUILT_SOURCE,
    );
    await expect(readFile(join(folder, "test/date.snap"))).rejects.toThrow(
      /ENOENT/,
    );
    expectSettled(await readRecord({ project, buildId }));
  }, 180_000);
});

describe("review rounds", () => {
  it("keeps a verified fix and undoes one that breaks a check", async () => {
    const project = await createRoundsProject({ tracked: _fixtures });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...BUILD_TURNS,
        ...createReviewTurns([
          createBugFinding({ bug: "bug one" }),
          createBugFinding({ bug: "bug two" }),
        ]),
        ...createSourceTurns("fixed\nbug two\n"),
        createToolBatchStep([
          makeWriteToolCallFromOptions({
            id: "call_source",
            path: "src/date.ts",
            content: "fixed\n",
          }),
          makeWriteToolCallFromOptions({
            id: "call_types",
            path: "src/types.ts",
            content: "broken\n",
          }),
          makeWriteToolCallFromOptions({
            id: "call_extra",
            path: "src/extra.ts",
            content: "extra\n",
          }),
        ]),
        _CLAIM,
        _CLAIM,
        _CLAIM,
        ...EMPTY_REVIEW,
      ],
    });
    const { buildId, report } = readDeliveryResult(run);
    const { project: folder } = project.fixture;
    const reviewRequests = findPrompts({ run, marker: "REVIEW_DATA=" }).length;
    const fixPrompts = findPrompts({ run, marker: "FIX_DATA=" });

    expect(_listStatuses(report.findings)).toEqual(["fixed", "open"]);
    expect(report.findings[1]?.reason).toMatch(/types \(exit 1\)/);
    expect(await readFile(join(folder, "src/date.ts"), "utf8")).toBe(
      "fixed\nbug two\n",
    );
    expect(await readFile(join(folder, "src/types.ts"), "utf8")).toBe(
      TYPES_SOURCE,
    );
    await expect(readFile(join(folder, "src/extra.ts"))).rejects.toThrow(
      /ENOENT/,
    );
    expect(report.checks).toMatchObject([
      { id: "dates", final: { exitCode: 0 } },
      { id: "types", final: { exitCode: 0 } },
    ]);
    expect(reviewRequests).toBe(2);
    expect(fixPrompts).toHaveLength(2);
    expect(fixPrompts[0]).toContain("Found bug one.");
    expect(fixPrompts[1]).toContain("Found bug two.");

    const record = await readRecord({ project, buildId });
    expectSettled(record);
    expect(
      record.steps.map((step) => {
        return step.label;
      }),
    ).toEqual([
      "starting run",
      "T1",
      "post-task run",
      "reproduce R1F1",
      "reproduce R1F2",
      "fix R1F1",
      "fix R1F2",
      "final run",
    ]);
    expect(record.finalRows).toEqual([
      { id: "dates", exitCode: 0 },
      { id: "types", exitCode: 0 },
      { id: "fix-R1F1", exitCode: 0 },
    ]);
    expect(run.stderr).toMatch(/fix of R1F1 was kept/);
    expect(run.stderr).toMatch(/fix of R1F2 was undone/);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 180_000);
});

type LoopEnd = {
  name: string;
  chatSteps: ScriptedChatStep[];
  statuses: string[];
  numFixPrompts: number;
  endReason: string;
  source?: string;
};

const _LOOP_ENDS: LoopEnd[] = [
  {
    name: "a review without findings",
    chatSteps: EMPTY_REVIEW,
    statuses: [],
    numFixPrompts: 0,
    endReason: LOOP_END_REASONS.noFindings,
  },
  {
    name: "an incomplete review",
    chatSteps: [createTextReplyStep("Looks good to me.")],
    statuses: [],
    numFixPrompts: 0,
    endReason: LOOP_END_REASONS.incompleteReview,
  },
  {
    name: "findings that nothing reproduces",
    chatSteps: createReviewTurns([
      createBugFinding({
        bug: "bug one",
        overrides: { command: "node -e 'process.exit(0)'" },
      }),
      createBugFinding({
        bug: "bug two",
        overrides: { path: "../outside.ts" },
      }),
    ]),
    statuses: ["unverified", "unverified"],
    numFixPrompts: 0,
    endReason: LOOP_END_REASONS.nothingReproduced,
  },
  {
    name: "a round without a kept fix",
    chatSteps: [
      ...createReviewTurns([createBugFinding({ bug: "bug one" })]),
      _CLAIM,
      _CLAIM,
      _CLAIM,
    ],
    statuses: ["open"],
    numFixPrompts: 1,
    endReason: LOOP_END_REASONS.noKeptFix,
  },
  {
    name: "a finding that repeats a fixed one",
    chatSteps: [
      ...createReviewTurns([createBugFinding({ bug: "bug one" })]),
      ...createSourceTurns("fixed\n\nbug two\n"),
      ...createReviewTurns([
        createBugFinding({
          bug: "bug one",
          overrides: { line: 3, excerpt: "bug two" },
        }),
      ]),
    ],
    statuses: ["fixed", "unverified"],
    numFixPrompts: 1,
    endReason: LOOP_END_REASONS.repeatedFinding,
    source: "fixed\n\nbug two\n",
  },
  {
    name: "two rounds",
    chatSteps: [
      ...createReviewTurns([createBugFinding({ bug: "bug one" })]),
      ...createSourceTurns("fixed\n\nbug two\n"),
      ...createReviewTurns([createBugFinding({ bug: "bug two" })]),
      ...createSourceTurns("fixed\n"),
    ],
    statuses: ["fixed", "fixed"],
    numFixPrompts: 2,
    endReason: LOOP_END_REASONS.roundLimit,
    source: "fixed\n",
  },
  {
    name: "a fix without guard budget",
    chatSteps: [
      ...createReviewTurns([
        createBugFinding({ bug: "bug one" }),
        createBugFinding({ bug: "bug two" }),
      ]),
      ...createSourceTurns("fixed\nhalf done\n").slice(0, 1),
      ...Array.from({ length: _MAX_UNCHANGED_TURNS }, (_unused, index) => {
        return createToolCallStep(
          makeReadToolCallFromOptions({
            id: `call_read_${index}`,
            path: "test/date.test.mjs",
            limit: index + 1,
          }),
        );
      }),
    ],
    statuses: ["open", "open"],
    numFixPrompts: 1,
    endReason: LOOP_END_REASONS.guardBudget,
  },
];

describe("how a review ends", () => {
  it.each(_LOOP_ENDS)(
    "goes to the final run after $name",
    async (loopEnd) => {
      const { chatSteps, statuses, numFixPrompts, endReason } = loopEnd;
      const { source = BUILT_SOURCE } = loopEnd;
      const project = await createRoundsProject({ tracked: _fixtures });
      const run = await project.runBuild({
        args: [project.plan.runId, "--non-interactive"],
        chatSteps: [...BUILD_TURNS, ...chatSteps],
      });
      const result = readDeliveryResult(run);
      const { buildId, state, report } = result;

      expect(state).toBe("ready");
      expect(_listStatuses(report.findings)).toEqual(statuses);
      expect(report.reviewRounds.at(-1)?.endReason).toBe(endReason);
      expect(findPrompts({ run, marker: "FIX_DATA=" })).toHaveLength(
        numFixPrompts,
      );
      expect(run.chatRequests).toHaveLength(
        BUILD_TURNS.length + chatSteps.length,
      );
      expect(run.stderr).toContain(endReason);
      expect(
        await readFile(join(project.fixture.project, "src/date.ts"), "utf8"),
      ).toBe(source);
      const record = await readRecord({ project, buildId });
      expectSettled(record);
      expect(record.steps.at(-1)?.label).toBe("final run");
      expect(await readBuildStatus({ project, buildId })).toEqual(result);
    },
    180_000,
  );
});
