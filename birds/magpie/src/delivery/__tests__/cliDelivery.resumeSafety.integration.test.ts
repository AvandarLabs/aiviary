import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createTextReplyStep,
  createToolCallStep,
  makeBashToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { runCheckpointGit } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readBuild, updateBuild } from "../store/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers.ts";
import {
  EMPTY_REVIEW,
  createDeliveryProject,
  createTestTurns,
  createWriteTurns,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
  stopBuildAtFix,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _WRITE_FIX = createWriteTurns({
  path: "src/date.ts",
  content: "fixed\n",
});

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Reads who holds the only workspace lock of a project. */
async function _readLock(
  project: DeliveryProject,
): Promise<{ buildId: string; processId: number }> {
  const directory = join(project.fixture.birdHome, "builds");
  const lockName = (await readdir(directory)).find((name) => {
    return name.endsWith(".lock");
  });
  if (lockName === undefined) {
    throw new Error("No build holds the workspace lock.");
  }
  return JSON.parse(await readFile(join(directory, lockName), "utf8")) as {
    buildId: string;
    processId: number;
  };
}

/** Kills a build while T2's command runs with half of its work done. */
async function _killBuildDuringFix(project: DeliveryProject): Promise<string> {
  const sourcePath = join(project.fixture.project, "src/date.ts");
  const running = project.runBuild({
    args: [project.plan.runId, "--non-interactive"],
    chatSteps: [
      ...createTestTurns(),
      createToolCallStep(
        makeBashToolCallFromOptions({
          id: "call_partial",
          command: "printf 'half done\\n' > src/date.ts && sleep 45",
        }),
      ),
    ],
  });
  await vi.waitFor(
    async () => {
      expect(await readFile(sourcePath, "utf8")).toBe("half done\n");
    },
    { timeout: 60_000, interval: 50 },
  );
  const { buildId, processId } = await _readLock(project);
  process.kill(processId, "SIGKILL");
  expect((await running).code).not.toBe(0);
  return buildId;
}

/** Resumes a build that must be refused before any request. */
async function _expectRefusal(
  options: Readonly<{
    project: DeliveryProject;
    buildId: string;
    problem: RegExp;
  }>,
): Promise<string> {
  const { project, buildId, problem } = options;
  const refused = await project.runBuild({
    args: ["--resume", buildId, "--accept-changes"],
  });
  const stderr = readDeliveryFailure(refused);
  expect(stderr).toMatch(problem);
  expect(refused.requests).toEqual([]);
  return stderr;
}

describe("resuming after a crash", () => {
  it("lists partial work as unknown and takes over the lock", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const buildId = await _killBuildDuringFix(project);
    await vi.waitFor(
      async () => {
        expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
      },
      { timeout: 10_000, interval: 200 },
    );
    expect((await _readLock(project)).buildId).toBe(buildId);
    expect((await readBuildStatus({ project, buildId })).state).toBe("stopped");

    const refused = await project.runBuild({ args: ["--resume", buildId] });
    const stderr = readDeliveryFailure(refused);
    expect(stderr).toMatch(/unknown source/);
    expect(stderr).toMatch(/changed\s+src\/date\.ts/);
    expect(refused.requests).toEqual([]);

    const resumed = await project.runBuild({
      args: ["--resume", buildId, "--accept-changes"],
      chatSteps: [..._WRITE_FIX, ...EMPTY_REVIEW],
    });
    const { state, report } = readDeliveryResult(resumed);
    expect(state).toBe("ready");
    expect(report.handEdits).toMatchObject([
      { source: "unknown", changes: [{ path: "src/date.ts" }] },
    ]);
  }, 180_000);
});

describe("resuming when something else moved", () => {
  it("refuses until Git is put back, then asks nothing", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const buildId = await stopBuildAtFix({ project });
    const git = (...args: string[]): Promise<string> => {
      return runCheckpointGit({
        repositoryDirectory: project.fixture.project,
        args,
      });
    };
    const head = (await git("rev-parse", "HEAD")).trim();
    await git("add", "src/date.ts");
    await _expectRefusal({ project, buildId, problem: /staged files/ });
    await git("commit", "-m", "by hand");
    const stderr = await _expectRefusal({
      project,
      buildId,
      problem: /HEAD moved/,
    });
    expect(stderr).toContain(`git reset --soft ${head}`);
    await git("reset", "--soft", head);
    await _expectRefusal({ project, buildId, problem: /staged files/ });
    await git("reset", "--", "src/date.ts");

    const resumed = await project.runBuild({
      args: ["--resume", buildId, "--non-interactive"],
      chatSteps: [..._WRITE_FIX, ...EMPTY_REVIEW],
    });
    const { state, report } = readDeliveryResult(resumed);
    expect(state).toBe("ready");
    expect(report.handEdits).toEqual([]);
  }, 180_000);

  it("refuses a live lock, a changed plan, and an ended build", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { scope, plan, fixture } = project;
    const run = await project.runBuild({
      args: [plan.runId, "--non-interactive"],
      chatSteps: [createTextReplyStep("I wrote nothing.")],
      ollamaUnavailable: true,
    });
    const buildId = /--resume ([0-9a-f]{32})/.exec(run.stderr)?.[1] ?? "";
    await withWorkspaceBuildLock({
      scope,
      buildId,
      processId: process.pid,
      run: async () => {
        await _expectRefusal({ project, buildId, problem: /already working/ });
      },
    });

    const draftPath = join(fixture.birdHome, "plans", plan.runId, "draft.json");
    const draftBytes = await readFile(draftPath);
    await writeFile(draftPath, `${draftBytes.toString("utf8")}\n`);
    await _expectRefusal({ project, buildId, problem: /plan/i });
    await writeFile(draftPath, draftBytes);

    const build = await readBuild({ scope, buildId });
    const published = await updateBuild({
      scope,
      expected: build,
      next: {
        ...build.record,
        state: "published",
        pullRequestUrl: "https://github.com/acme/demo/pull/1",
      },
    });
    await _expectRefusal({ project, buildId, problem: /already published/ });
    await updateBuild({
      scope,
      expected: published,
      next: { ...published.record, state: "closed" },
    });
    await _expectRefusal({ project, buildId, problem: /already closed/ });
  }, 120_000);
});
