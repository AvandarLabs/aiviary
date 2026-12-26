import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text as readText } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { createBuild, readBuild } from "../store/storeHelpers/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers/workspaceLockHelpers.ts";
import {
  DATE_TEST,
  TEST_FIRST_TASKS,
  createDeliveryProject,
  findResumeId,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";
import {
  createWorkspaceBuild,
  seedDecidedPlan,
  seedPendingPlan,
} from "./deliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Lists the builds that were saved in the project's private home. */
async function _listBuilds(project: DeliveryProject): Promise<string[]> {
  const names = await readdir(join(project.fixture.birdHome, "builds")).catch(
    () => {
      return [];
    },
  );
  return names.filter((name) => {
    return !name.startsWith(".");
  });
}

/** Saves a build as a process that has ended would have left it. */
async function _saveCrashedBuild(
  project: DeliveryProject,
): Promise<BuildRecord> {
  const { scope, plan } = project;
  const { draft, decision } = plan.files;
  if (draft === undefined || decision === undefined) {
    throw new Error("An approved plan has a draft and a decision file.");
  }
  const { record } = await createBuild({
    scope,
    build: createWorkspaceBuild({
      scope,
      overrides: {
        planId: plan.runId,
        planPins: { draft, decision, draftSha256: plan.draftSha256 ?? "" },
        checks: [DATE_TEST],
      },
    }),
  });
  return record;
}

describe("refusals before any model request", () => {
  it("answers help, version, and grammar errors without work", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const help = await project.runBuild({ args: ["--help"] });
    expect(help).toMatchObject({ code: 0, stderr: "", requests: [] });
    expect(help.stdout).toContain("magpie --magpie-build <plan-id>");
    const version = await project.runBuild({ args: ["--version"] });
    expect(version.stdout).toMatch(/^magpie \d+\.\d+\.\d+\n$/);

    const unknown = await project.runBuild({ args: ["--bogus\u001b[31m"] });
    const stderr = readDeliveryFailure(unknown);
    expect(stderr).toContain("--bogus\\x1b[31m");
    expect(stderr).toContain("--magpie-build --help");
    expect(unknown.requests).toEqual([]);
    expect(await _listBuilds(project)).toEqual([]);
  }, 60_000);

  it("refuses plans that are missing, undecided, declined, or stale", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { scope } = project;
    const options = {
      fixture: { scope },
      checks: [DATE_TEST],
      tasks: TEST_FIRST_TASKS,
    };
    const pending = await seedPendingPlan(options);
    const declined = await seedDecidedPlan({
      ...options,
      decision: "declined",
    });
    const expectRefusal = async (
      planId: string,
      problem: RegExp,
    ): Promise<void> => {
      const refused = await project.runBuild({
        args: [planId, "--non-interactive"],
      });
      expect(readDeliveryFailure(refused)).toMatch(problem);
      expect(refused.requests).toEqual([]);
    };

    await expectRefusal("0".repeat(32), /No saved plan/);
    await expectRefusal(pending.runId, /waiting for your decision/);
    await expectRefusal(declined.runId, /was declined/);
    await writeFile(join(project.fixture.project, "src/date.ts"), "edited\n");
    await expectRefusal(project.plan.runId, /drifted|changed/i);
    expect(await _listBuilds(project)).toEqual([]);
  }, 90_000);

  it("refuses a second build in the same folder", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { scope } = project;
    const { buildId } = await _saveCrashedBuild(project);
    await withWorkspaceBuildLock({
      scope,
      buildId,
      processId: process.pid,
      run: async () => {
        const refused = await project.runBuild({
          args: [project.plan.runId, "--non-interactive"],
        });
        expect(readDeliveryFailure(refused)).toContain(
          `Build ${buildId} (process ${process.pid}) is already working`,
        );
        expect(refused.requests).toEqual([]);
        expect(await readBuildStatus({ project, buildId })).toMatchObject({
          state: "running",
        });
        const close = await project.runBuild({
          args: ["--resume", buildId, "--close"],
        });
        expect(readDeliveryFailure(close)).toContain("already working");
      },
    });
    expect(await _listBuilds(project)).toEqual([buildId]);
  }, 90_000);

  it("shows and closes a build whose process is gone", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { buildId } = await _saveCrashedBuild(project);

    const status = await readBuildStatus({ project, buildId });
    expect(status).toMatchObject({
      state: "stopped",
      report: {
        stop: { reason: expect.stringContaining("ended without saving") },
      },
    });
    const { record } = await readBuild({ scope: project.scope, buildId });
    expect(record.state).toBe("running");

    const closed = await project.runBuild({
      args: ["--resume", buildId, "--close"],
      ollamaUnavailable: true,
    });
    expect(readDeliveryResult(closed).state).toBe("closed");
  }, 60_000);
});

describe("a lost terminal", () => {
  it("does not end the command when stderr is gone", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { buildId } = await _saveCrashedBuild(project);
    const { fixture } = project;
    const child = spawn(
      process.execPath,
      [MAGPIE_MAIN_PATH, "--magpie-build", "--resume", buildId, "--status"],
      {
        cwd: fixture.project,
        env: { PATH: process.env["PATH"], HOME: fixture.home },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stderr.destroy();
    const [stdout, [code]] = await Promise.all([
      readText(child.stdout),
      once(child, "close"),
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ buildId, state: "stopped" });
  }, 30_000);
});

describe("a starting run that cannot finish", () => {
  it.each([
    {
      name: "a refused check",
      check: { id: "dates", command: "rm -rf scratch; node -e 0" },
      problem: /dates.*denied/i,
    },
    {
      name: "a check that changes files",
      check: {
        id: "dates",
        command: `node -e 'require("node:fs").writeFileSync("made.txt", "x")'`,
      },
      problem: /made\.txt/,
    },
  ])(
    "stops for $name without a chat request",
    async ({ check, problem }) => {
      const project = await createDeliveryProject({
        tracked: _fixtures,
        checks: [check],
      });
      const run = await project.runBuild({
        args: [project.plan.runId, "--non-interactive"],
      });
      const stderr = readDeliveryFailure(run);
      expect(stderr).toMatch(/stopped at starting run/);
      expect(stderr).toMatch(problem);
      expect(run.chatRequests).toEqual([]);
      const { state, report } = await readBuildStatus({
        project,
        buildId: findResumeId(stderr),
      });
      expect(state).toBe("stopped");
      expect(report.checks[0]?.start).toBeUndefined();
    },
    60_000,
  );

  it("stops when Ollama is not running", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      ollamaUnavailable: true,
    });
    const stderr = readDeliveryFailure(run);
    expect(stderr).toMatch(/Ollama/);
    expect(run.chatRequests).toEqual([]);
    const buildId = findResumeId(stderr);
    expect(await readBuildStatus({ project, buildId })).toMatchObject({
      state: "stopped",
    });
  }, 60_000);
});
