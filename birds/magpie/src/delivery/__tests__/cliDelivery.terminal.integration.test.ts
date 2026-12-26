import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { waitForFileExists } from "../../guards/__tests__/cliEvidenceHelpers.ts";
import { makeControlledCancelCheckCommand } from "../../guards/__tests__/cliEvidenceRpcAbortHelpers.ts";
import {
  assertCleanPtyTelemetry,
  findLiveProcessesByArgMarker,
} from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { createInterruptibleChatHandler } from "../../planning/__tests__/cliPlanningPtyFlowHelpers.ts";
import type {
  CliFixture,
  CliPtyStep,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readBuild } from "../store/storeHelpers/storeHelpers.ts";
import {
  DATE_TEST_SOURCE,
  EMPTY_REVIEW,
  LEAVE_BUILD_STEP,
  TEST_FIRST_TASKS,
  createDeliveryProject,
  createWriteTurns,
  findResumeId,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";
import { seedApprovedPlan } from "./deliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _TURNS: ScriptedChatStep[] = [
  ...createWriteTurns({
    path: "test/date.test.mjs",
    content: DATE_TEST_SOURCE,
  }),
  ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Requires that an interrupted build was saved and left nothing running. */
async function _expectInterrupted(
  options: Readonly<{
    project: DeliveryProject;
    stderr: string;
    stage: string;
  }>,
): Promise<void> {
  const { project, stderr, stage } = options;
  const buildId = findResumeId(stderr);
  expect(stderr).toMatch(new RegExp(`stopped at ${stage}`));
  expect(stderr).toMatch(/cancelled/);
  const { record } = await readBuild({ scope: project.scope, buildId });
  expect(record).toMatchObject({
    state: "stopped",
    isTreeSaved: true,
    stop: { stage },
  });
  expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
}

describe("Ctrl-C during a build", () => {
  it("stops during a model turn", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const startedFile = join(project.fixture.root, "turn-started");
    const run = await project.fixture.runCli({
      args: ["--magpie-build", project.plan.runId],
      handlers: { chat: createInterruptibleChatHandler(startedFile) },
      timeoutMs: 60_000,
      pty: { steps: [{ waitForFile: startedFile, send: "\u0003" }] },
    });

    assertCleanPtyTelemetry(run);
    const stderr = readDeliveryFailure(run);
    await _expectInterrupted({ project, stderr, stage: "T1" });
    // The model changed nothing yet, so T1 has no snapshot. The one of the
    // starting run must not be offered instead.
    expect(stderr).toContain("Snapshot: none is known for this stop.");
    expect(stderr).not.toContain("guards/run-");
  }, 90_000);

  it("stops during a check", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { root } = project.fixture;
    const startedFile = join(root, "check-started");
    const holdFile = join(root, "check-hold");
    await writeFile(holdFile, "HOLD\n");
    const command = makeControlledCancelCheckCommand({
      holdFile,
      startedFile,
      delayedFile: join(root, "check-delayed"),
    });
    const plan = await seedApprovedPlan({
      fixture: { scope: project.scope },
      checks: [{ id: "dates", command }],
      tasks: TEST_FIRST_TASKS,
    });
    const run = await project.runBuild({
      args: [plan.runId],
      pty: { steps: [{ waitForFile: startedFile, send: "\u0003" }] },
    });

    assertCleanPtyTelemetry(run);
    const stderr = readDeliveryFailure(run);
    expect(run.chatRequests).toEqual([]);
    await _expectInterrupted({ project, stderr, stage: "starting run" });
    const { birdHome } = project.fixture;
    const runNames = (await readdir(join(birdHome, "guards"))).filter(
      (name) => {
        return name.startsWith("run-");
      },
    );
    expect(runNames).toHaveLength(1);
    expect(stderr).toMatch(new RegExp(`Snapshot: .*/guards/${runNames[0]}`));
    const { report } = await readBuildStatus({
      project,
      buildId: findResumeId(stderr),
    });
    expect(report.directories.at(-1)).toMatch(new RegExp(`${runNames[0]}$`));
    expect(await findLiveProcessesByArgMarker(startedFile)).toEqual([]);
  }, 90_000);

  it("shows an edit that a person made while a check ran", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { root, project: folder } = project.fixture;
    const startedFile = join(root, "check-started");
    const editedFile = join(root, "edit-made");
    const holdFile = join(root, "check-hold");
    await writeFile(holdFile, "HOLD\n");
    const command = makeControlledCancelCheckCommand({
      holdFile,
      startedFile,
      delayedFile: join(root, "check-delayed"),
    });
    const plan = await seedApprovedPlan({
      fixture: { scope: project.scope },
      checks: [{ id: "dates", command }],
      tasks: TEST_FIRST_TASKS,
    });
    const running = project.runBuild({
      args: [plan.runId],
      pty: { steps: [{ waitForFile: editedFile, send: "\u0003" }] },
    });
    await waitForFileExists({ filePath: startedFile, timeoutMs: 60_000 });
    await writeFile(join(folder, "src/date.ts"), "edited by hand\n");
    await writeFile(editedFile, "");
    const buildId = findResumeId(readDeliveryFailure(await running));

    const resumed = await project.runBuild({ args: ["--resume", buildId] });
    const stderr = readDeliveryFailure(resumed);
    expect(stderr).toMatch(/unknown source/);
    expect(stderr).toMatch(/changed\s+src\/date\.ts/);
    expect(resumed.requests).toEqual([]);
  }, 120_000);
});

describe("consent on a terminal", () => {
  const _QUESTION = "Allow this command?";
  const _ALLOW: CliPtyStep[] = [
    { waitFor: _QUESTION, delayMs: 200, send: "\u001b[B" },
    { waitFor: "❯ Allow", send: "\r" },
  ];
  const _REFUSE: CliPtyStep[] = [
    { waitFor: _QUESTION, delayMs: 200, send: "\r" },
  ];

  it("goes on when only a measured check is refused", async () => {
    const project = await createDeliveryProject({
      tracked: _fixtures,
      checks: [
        { id: "dates", command: "rm -rf scratch; node test/date.test.mjs" },
      ],
    });
    const run = await project.runBuild({
      args: [project.plan.runId],
      chatSteps: [..._TURNS, ...EMPTY_REVIEW],
      pty: {
        // The start, T1's measurement, T2 before and after, both last runs.
        steps: [
          ..._ALLOW,
          ..._REFUSE,
          ..._ALLOW,
          ..._ALLOW,
          ..._ALLOW,
          ..._ALLOW,
          LEAVE_BUILD_STEP,
        ],
      },
    });

    assertCleanPtyTelemetry(run);
    expect(run.stderr).toMatch(/recursive delete on:\s+\S+project\/scratch/);
    const { report } = readDeliveryResult(run);
    expect(report.tasks).toMatchObject([
      {
        status: "done",
        measuredRows: [{ id: "dates", failureKind: "denied" }],
      },
      { status: "done", isVerified: true },
    ]);
  }, 120_000);
});
