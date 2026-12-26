import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createTextReplyStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  assertCleanPtyTelemetry,
  findLiveProcessesByArgMarker,
} from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type {
  CliFixture,
  CliPtyStep,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { StepRecord } from "../records/delivery.types.ts";
import { readBuild } from "../store/storeHelpers/storeHelpers.ts";
import {
  DATE_TEST_SOURCE,
  EMPTY_REVIEW,
  LEAVE_BUILD_STEP,
  createDeliveryProject,
  createTestTurns,
  createWriteTurns,
  readDeliveryFailure,
  readDeliveryResult,
  stopBuildAtFix,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

/** The date test, which also counts its runs outside the project. */
const _COUNTING_TEST_SOURCE = `import { appendFileSync } from "node:fs";
appendFileSync("../check-runs", "x");
${DATE_TEST_SOURCE}`;

const _DONE = createTextReplyStep("Nothing is left to do.");

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Replaces a file of the project, as a person would between two runs. */
async function _editByHand(
  options: Readonly<{ project: DeliveryProject; content: string }>,
): Promise<void> {
  const { project, content } = options;
  await writeFile(join(project.fixture.project, "src/date.ts"), content);
}

/** Reads the exact bytes of a saved build. */
async function _readBuildBytes(
  options: Readonly<{ project: DeliveryProject; buildId: string }>,
): Promise<string> {
  const { project, buildId } = options;
  const { birdHome } = project.fixture;
  return readFile(join(birdHome, "builds", buildId, "build.json"), "utf8");
}

/** Lists the steps that a build has run, by label. */
function _listLabels(steps: readonly StepRecord[]): string[] {
  return steps.map((step) => {
    return step.label;
  });
}

describe("resuming a build whose files were edited by hand", () => {
  it("needs --accept-changes without a terminal, then goes on", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const buildId = await stopBuildAtFix({
      project,
      testSource: _COUNTING_TEST_SOURCE,
    });
    const countPath = join(project.fixture.root, "check-runs");
    const runsBefore = await readFile(countPath, "utf8");
    const bytesBefore = await _readBuildBytes({ project, buildId });
    await _editByHand({ project, content: "fixed by hand\n" });

    const refused = await project.runBuild({ args: ["--resume", buildId] });
    const stderr = readDeliveryFailure(refused);
    expect(stderr).toMatch(/changed\s+src\/date\.ts/);
    expect(stderr).toContain(`--resume ${buildId} --accept-changes`);
    expect(stderr).toContain(`--resume ${buildId} --status`);
    expect(refused.chatRequests).toHaveLength(0);
    expect(await readFile(countPath, "utf8")).toBe(runsBefore);
    expect(await _readBuildBytes({ project, buildId })).toBe(bytesBefore);

    const resumed = await project.runBuild({
      args: ["--resume", buildId, "--accept-changes"],
      chatSteps: [_DONE, ...EMPTY_REVIEW],
    });
    const { state, report } = readDeliveryResult(resumed);
    expect(state).toBe("ready");
    expect(report.stop).toBeUndefined();
    expect(report.handEdits).toMatchObject([
      { source: "hand", changes: [{ path: "src/date.ts", change: "changed" }] },
    ]);
    expect(resumed.chatRequests).toHaveLength(2);
    const message = JSON.stringify(resumed.chatRequests[0]?.body);
    expect(message).toContain('\\"finishedTasks\\":[\\"T1\\"]');
    expect(message).toMatch(/acceptedChanges[^\]]*src\/date\.ts/);
    const { record } = await readBuild({ scope: project.scope, buildId });
    // T1 is not built again, and every check runs before the model does.
    expect(_listLabels(record.steps).slice(4)).toEqual([
      "rerun after accepted changes",
      "T2",
      "post-task run",
      "final run",
    ]);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 180_000);

  it("asks on a terminal, with stopping as the first answer", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const buildId = await stopBuildAtFix({ project });
    const bytesBefore = await _readBuildBytes({ project, buildId });
    await _editByHand({ project, content: "fixed by hand\n" });
    const waitForMenu: CliPtyStep = { waitFor: "❯ Stop here", delayMs: 200 };
    const answers = { enter: "\r", escape: "\u001b", ctrlC: "\u0003" };
    for (const key of Object.values(answers)) {
      const refused = await project.runBuild({
        args: ["--resume", buildId],
        pty: { steps: [{ ...waitForMenu, send: key }] },
      });
      assertCleanPtyTelemetry(refused);
      expect(readDeliveryFailure(refused)).toMatch(/not accepted/);
      expect(refused.requests).toEqual([]);
      expect(await _readBuildBytes({ project, buildId })).toBe(bytesBefore);
    }

    const accepted = await project.runBuild({
      args: ["--resume", buildId],
      chatSteps: [_DONE, ...EMPTY_REVIEW],
      pty: {
        steps: [
          { ...waitForMenu, send: "\u001b[B" },
          { waitFor: "❯ Accept these changes", send: "\r" },
          LEAVE_BUILD_STEP,
        ],
      },
    });
    assertCleanPtyTelemetry(accepted);
    expect(readDeliveryResult(accepted).report.handEdits).toHaveLength(1);
  }, 180_000);
});

describe("resuming a ready build", () => {
  it("repeats its report, or only the final run for changed files", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const built = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...createTestTurns(),
        ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
        ...EMPTY_REVIEW,
      ],
    });
    const { buildId, report } = readDeliveryResult(built);

    const repeated = await project.runBuild({
      args: ["--resume", buildId, "--base", "develop", "--remote", "fork"],
      ollamaUnavailable: true,
    });
    expect(repeated.requests).toEqual([]);
    expect(readDeliveryResult(repeated)).toMatchObject({
      state: "ready",
      report,
    });
    const { record } = await readBuild({ scope: project.scope, buildId });
    expect(record).toMatchObject({ base: "develop", remote: "fork" });

    await _editByHand({ project, content: "fixed twice\n" });
    const accepted = await project.runBuild({
      args: ["--resume", buildId, "--accept-changes"],
    });
    expect(accepted.chatRequests).toEqual([]);
    expect(readDeliveryResult(accepted).state).toBe("ready");
    await _editByHand({ project, content: "broken\n" });
    const broken = await project.runBuild({
      args: ["--resume", buildId, "--accept-changes"],
    });
    const stderr = readDeliveryFailure(broken);
    expect(stderr).toMatch(/stopped at final run/);
    expect(stderr).toMatch(/Failing checks: dates/);
    const last = await readBuild({ scope: project.scope, buildId });
    expect(last.record.state).toBe("stopped");
    expect(_listLabels(last.record.steps).slice(-4)).toEqual([
      "post-task run",
      "final run",
      "final run",
      "final run",
    ]);
  }, 180_000);
});
