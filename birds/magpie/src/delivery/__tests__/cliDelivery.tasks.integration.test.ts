import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createTextReplyStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  DATE_TEST,
  DATE_TEST_SOURCE,
  EMPTY_REVIEW,
  TEST_FIRST_TASKS,
  createDeliveryProject,
  createWriteTurns,
  findResumeId,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import { seedApprovedPlan } from "./deliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _WRITE_TEST = createWriteTurns({
  path: "test/date.test.mjs",
  content: DATE_TEST_SOURCE,
});

const _WRITE_FIX = createWriteTurns({
  path: "src/date.ts",
  content: "fixed\n",
});

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

describe("magpie --magpie-build", () => {
  it("builds a test-first plan, then reports and closes it offline", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [..._WRITE_TEST, ..._WRITE_FIX, ...EMPTY_REVIEW],
    });
    const result = readDeliveryResult(run);
    const { buildId, report } = result;

    expect(result).toMatchObject({
      planId: project.plan.runId,
      state: "ready",
    });
    expect(report.tasks).toMatchObject([
      {
        taskId: "T1",
        status: "done",
        isVerified: false,
        measuredRows: [{ id: "dates", exitCode: 1 }],
        changedPaths: ["test/date.test.mjs"],
        outsidePlan: [],
      },
      {
        taskId: "T2",
        status: "done",
        isVerified: true,
        measuredRows: [],
        changedPaths: ["src/date.ts"],
      },
    ]);
    expect(report.checks).toMatchObject([
      { id: "dates", start: { exitCode: 1 }, final: { exitCode: 0 } },
    ]);
    expect(
      report.criteria.map((criterion) => {
        return criterion.isVerified;
      }),
    ).toEqual([true, false]);
    expect(run.chatRequests).toHaveLength(5);
    expect(JSON.stringify(run.chatRequests[2]?.body)).toContain("TASK_DATA=");
    expect(run.stderr).toMatch(/T1: Write the failing date test\./);
    expect(run.stderr).toMatch(/write test\/date\.test\.mjs/);
    expect(run.stderr).toMatch(/dates: exit 1/);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);

    expect(await readBuildStatus({ project, buildId })).toEqual(result);

    const openArgs = ["--resume", buildId, "--open-pr", "a".repeat(64)];
    const opened = await project.runBuild({ args: openArgs });
    expect(readDeliveryFailure(opened)).toMatch(/has no pull request/);
    expect(opened.requests).toEqual([]);

    const closeArgs = ["--resume", buildId, "--close"];
    const closed = await project.runBuild({
      args: closeArgs,
      ollamaUnavailable: true,
    });
    expect(closed.requests).toEqual([]);
    const closedResult = readDeliveryResult(closed);
    expect(closedResult.state).toBe("closed");
    expect(closedResult.nextCommand).toBeUndefined();
    const closedAgain = await project.runBuild({ args: closeArgs });
    expect(readDeliveryFailure(closedAgain)).toContain("already closed");
  }, 180_000);

  it("reports files outside the plan, uncommitted files, and old failures", async () => {
    const project = await createDeliveryProject({
      tracked: _fixtures,
      checks: [DATE_TEST, { id: "old", command: "node -e 'process.exit(3)'" }],
      files: { "test/date.test.mjs": DATE_TEST_SOURCE },
      uncommittedFiles: { "todo.txt": "later\n" },
    });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...createWriteTurns({ path: "notes.md", content: "Notes.\n" }),
        ..._WRITE_FIX,
        ...EMPTY_REVIEW,
      ],
    });
    const { report } = readDeliveryResult(run);

    expect(report.tasks[0]).toMatchObject({
      changedPaths: ["notes.md"],
      outsidePlan: ["notes.md"],
    });
    expect(report.checks[1]).toMatchObject({
      id: "old",
      start: { exitCode: 3 },
      final: { exitCode: 3 },
    });
    expect(run.stderr).toMatch(/uncommitted changes.*: todo\.txt/);
    expect(run.stderr).toMatch(/outside the plan: notes\.md/i);
    expect(run.stderr).toMatch(/old: exit 3/);
  }, 120_000);

  it("builds without checks or Git, and proves nothing", async () => {
    const manual = { steps: "Read the file.", expected: "It is right." };
    const tasks: PlanTask[] = [
      {
        id: "T1",
        action: "Fix the date.",
        files: ["src/date.ts"],
        links: [
          { criterionId: "C1", manual },
          { criterionId: "C2", manual },
        ],
      },
      {
        id: "T2",
        action: "Check that nothing else is needed.",
        files: ["src/date.ts"],
        links: [{ criterionId: "C1", manual }],
      },
    ];
    const project = await createDeliveryProject({
      tracked: _fixtures,
      checks: [],
      tasks,
      isGitRepo: false,
    });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ..._WRITE_FIX,
        createTextReplyStep("Nothing to do."),
        ...EMPTY_REVIEW,
      ],
    });
    const { state, report } = readDeliveryResult(run);

    expect(state).toBe("ready");
    expect(report.tasks).toMatchObject([
      { status: "done", isVerified: false, changedPaths: ["src/date.ts"] },
      { status: "done", isVerified: false, changedPaths: [] },
    ]);
    expect(
      report.criteria.some((criterion) => {
        return criterion.isVerified;
      }),
    ).toBe(false);
    expect(run.stderr).toMatch(/no declared checks/i);
    expect(run.stderr).toMatch(/not a Git repository/i);
    expect(run.stderr).toMatch(/T2 changed no files/i);
    // Without a check there is nothing to run at the end either.
    expect(run.stderr).not.toMatch(/every check on the final files/i);
  }, 90_000);
});

describe("a build that stops", () => {
  it("stops at a regression after two failed repairs", async () => {
    const claim = createTextReplyStep("Everything passes now.");
    const project = await createDeliveryProject({
      tracked: _fixtures,
      checks: [
        DATE_TEST,
        {
          id: "keeps",
          command: `node -e 'process.exit(require("node:fs").readFileSync("src/date.ts", "utf8").includes("return") ? 0 : 1)'`,
        },
      ],
    });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [..._WRITE_TEST, ..._WRITE_FIX, claim, claim],
    });
    const stderr = readDeliveryFailure(run);
    const buildId = findResumeId(stderr);

    expect(run.chatRequests).toHaveLength(6);
    expect(stderr).toMatch(/stopped at T2/);
    expect(stderr).toMatch(/Failing checks: keeps/);
    expect(stderr).toMatch(/src\/date\.ts/);
    expect(stderr).toMatch(/guards\/run-[0-9a-f]+/);
    expect(stderr).toContain(`--resume ${buildId} --status`);
    const status = await readBuildStatus({ project, buildId });
    expect(status).toMatchObject({
      state: "stopped",
      report: {
        stop: { stage: "T2", failingIds: ["keeps"] },
        tasks: [
          { status: "done", isVerified: true },
          { status: "pending", changedPaths: ["src/date.ts"] },
        ],
      },
    });
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 120_000);

  it("stops when a measured check changes files", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: createWriteTurns({
        path: "test/date.test.mjs",
        content:
          'import { writeFileSync } from "node:fs";\nwriteFileSync("made.txt", "x");\nprocess.exit(1);\n',
      }),
    });
    const stderr = readDeliveryFailure(run);

    expect(stderr).toMatch(/stopped at measure T1/);
    expect(stderr).toMatch(/made\.txt/);
    const status = await readBuildStatus({
      project,
      buildId: findResumeId(stderr),
    });
    expect(status.report.tasks[0]).toMatchObject({
      status: "built",
      measuredRows: [],
      changedPaths: ["test/date.test.mjs"],
    });
  }, 90_000);

  it("stops when a check fails only after the last task", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { fixture } = project;
    const scriptPath = join(fixture.root, "late.cjs");
    const buildsPath = JSON.stringify(join(fixture.birdHome, "builds"));
    // Fails once the start, both tasks, and T1's measurement are saved.
    await writeFile(
      scriptPath,
      `const fs = require("node:fs");
const [id] = fs.readdirSync(${buildsPath}).filter((name) => /^[0-9a-f]{32}$/.test(name));
const build = JSON.parse(fs.readFileSync(\`\${${buildsPath}}/\${id}/build.json\`, "utf8"));
process.exit(build.steps.length === 4 ? 1 : 0);
`,
    );
    const lateProject = {
      ...project,
      plan: await seedApprovedPlan({
        fixture: { scope: project.scope },
        checks: [DATE_TEST, { id: "late", command: `node '${scriptPath}'` }],
        tasks: TEST_FIRST_TASKS,
      }),
    };
    const run = await lateProject.runBuild({
      args: [lateProject.plan.runId, "--non-interactive"],
      chatSteps: [..._WRITE_TEST, ..._WRITE_FIX],
    });
    const stderr = readDeliveryFailure(run);

    expect(stderr).toMatch(/stopped at post-task run/);
    expect(stderr).toMatch(/Failing checks: late/);
    const { report } = await readBuildStatus({
      project,
      buildId: findResumeId(stderr),
    });
    expect(
      report.tasks.map((task) => {
        return task.status;
      }),
    ).toEqual(["done", "done"]);
    expect(await readFile(join(fixture.project, "src/date.ts"), "utf8")).toBe(
      "fixed\n",
    );
  }, 90_000);
});
