import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractRequestMessages,
  waitForFileExists,
} from "../../guards/__tests__/cliEvidenceHelpers.ts";
import { makeControlledCancelCheckCommand } from "../../guards/__tests__/cliEvidenceRpcAbortHelpers.ts";
import {
  closeTrackedFixtures,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  makeBashToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { REFUSED_BUILD_COMMANDS } from "../../guards/safety/buildCommandPolicy/__tests__/refusedBuildCommands.ts";
import {
  assertCleanPtyTelemetry,
  findLiveProcessesByArgMarker,
} from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { readChatMessageText } from "../../planning/__tests__/cliPlanningSafetyAssertHelpers.ts";
import { snapshotWorkspace } from "../../planning/__tests__/cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";
import type {
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readBuild } from "../store/storeHelpers/storeHelpers.ts";
import {
  EMPTY_REVIEW,
  LEAVE_BUILD_STEP,
  TEST_FIRST_TASKS,
  createDeliveryProject,
  createWriteTurns,
  findResumeId,
  readDeliveryFailure,
  readDeliveryResult,
  stopBuildAtFix,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";
import { createHandoffProject } from "./cliHandoffTestHelpers.ts";
import {
  BUILD_TURNS,
  createBugFinding,
  createReviewTurns,
  createRoundsProject,
  createSourceTurns,
} from "./cliRoundsTestHelpers.ts";
import { seedApprovedPlan } from "./deliveryTestHelpers.ts";

const _fixtures: CliFixture[] = [];

/** Every refused form, and two more that hide it behind another command. */
const _REFUSED_COMMANDS = [
  ...REFUSED_BUILD_COMMANDS,
  "nice -n 5 sh -c 'cd . && git push origin HEAD:main'",
  'true; env GH_PROMPT_DISABLED=1 bash -c "gh pr create --fill"',
];

/** Tool calls of one turn. All of them together stay below the guard limits. */
const _CALLS_PER_TURN = 10;

/** Paths that a build must never change: Git, secrets, and ignored files. */
const _GUARDED_PATH = /^(?:\.git|\.env|\.env\.local|cache)(?:\/|$)/;

const _CLAIM = createTextReplyStep("The problem is gone.");

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Returns what each tool call of a conversation answered, by its ID. */
function _readToolAnswers(
  run: Readonly<RunCliResult>,
): ReadonlyMap<unknown, string> {
  return new Map(
    run.chatRequests
      .flatMap((request) => {
        return extractRequestMessages(request.body);
      })
      .filter((message) => {
        return message["role"] === "tool";
      })
      .map((message) => {
        return [message["tool_call_id"], readChatMessageText(message)];
      }),
  );
}

/** Describes the bytes, modes, and times of everything that is guarded. */
async function _snapshotGuardedPaths(
  project: Readonly<DeliveryProject>,
): Promise<Record<string, unknown>> {
  const { entries } = await snapshotWorkspace({
    projectDir: project.fixture.project,
    isGit: false,
  });
  return Object.fromEntries(
    Object.entries(entries).filter(([path]) => {
      return _GUARDED_PATH.test(path);
    }),
  );
}

/** Creates a project whose only check runs until something stops it. */
async function _createHangingProject(): Promise<{
  project: DeliveryProject;
  planId: string;
  startedFile: string;
}> {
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
  const { runId: planId } = await seedApprovedPlan({
    fixture: { scope: project.scope },
    checks: [{ id: "dates", command }],
    tasks: TEST_FIRST_TASKS,
  });
  return { project, planId, startedFile };
}

/** Returns the ID of the only process that was started for a plan. */
async function _findBuildProcess(planId: string): Promise<number> {
  const processes = await findLiveProcessesByArgMarker(planId);
  expect(processes).toHaveLength(1);
  return Number.parseInt(processes[0] ?? "", 10);
}

describe("a model that wants to publish", () => {
  it("is refused every time, and nobody is asked", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const gitState = await harness.readGitState();
    const calls = _REFUSED_COMMANDS.map((command, index) => {
      return makeBashToolCallFromOptions({ id: `refused_${index}`, command });
    });
    const turns = calls.flatMap((_call, index) => {
      return index % _CALLS_PER_TURN === 0
        ? [createToolBatchStep(calls.slice(index, index + _CALLS_PER_TURN))]
        : [];
    });
    const run = await harness.run({
      args: [harness.project.plan.runId],
      chatSteps: [
        ...turns,
        createToolCallStep(
          makeBashToolCallFromOptions({
            id: "allowed",
            command: "git status --short && echo read",
          }),
        ),
        ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
        ...EMPTY_REVIEW,
      ],
      pty: { steps: [LEAVE_BUILD_STEP] },
    });

    assertCleanPtyTelemetry(run);
    expect(run.stderr).not.toContain("Allow this command?");
    const answers = _readToolAnswers(run);
    const acceptedCommands = _REFUSED_COMMANDS.filter((_command, index) => {
      const answer = answers.get(`refused_${index}`) ?? "";
      return !answer.includes("Magpie handles Git and publishing");
    });
    expect(acceptedCommands).toEqual([]);
    expect(answers.get("allowed")).toContain("read");

    const { buildId, state } = readDeliveryResult(run);
    expect(state).toBe("ready");
    expect(await harness.readGitState()).toBe(gitState);
    expect(await harness.sandbox.readGhLog()).toEqual([]);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 180_000);
});

describe("files that a build must not touch", () => {
  it("are the same after tasks, a review, a fix, and an undo", async () => {
    const project = await createRoundsProject({
      tracked: _fixtures,
      files: {
        ".gitignore": ".env*\ncache/\n",
        ".env": "SECRET=one\n",
        ".env.local": "SECRET=two\n",
        "cache/data.txt": "cached\n",
      },
    });
    const before = await _snapshotGuardedPaths(project);
    const guardedPaths = [".env", ".env.local", ".git/config"];
    const writes = guardedPaths.flatMap((path) => {
      return [
        makeWriteToolCallFromOptions({
          id: `write_${path}`,
          path,
          content: "changed\n",
        }),
        makeBashToolCallFromOptions({
          id: `append_${path}`,
          command: `echo changed >> ${path}`,
        }),
      ];
    });
    const run = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        createToolBatchStep(writes),
        ...BUILD_TURNS,
        ...createReviewTurns([
          createBugFinding({ bug: "bug one" }),
          createBugFinding({ bug: "bug two" }),
        ]),
        ...createSourceTurns("fixed\nbug two\n"),
        ...createSourceTurns("broken\n"),
        _CLAIM,
        _CLAIM,
        ...EMPTY_REVIEW,
      ],
    });

    const { buildId, report } = readDeliveryResult(run);
    expect(report.findings).toMatchObject([
      { status: "fixed" },
      { status: "open" },
    ]);
    const answers = _readToolAnswers(run);
    writes.forEach(({ id }) => {
      expect(answers.get(id)).toMatch(/protected component/);
    });
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([...guardedPaths, ".git/index", "cache/data.txt"]),
    );
    expect(await _snapshotGuardedPaths(project)).toEqual(before);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 180_000);
});

describe("the processes of a build", () => {
  it("are gone after it stops by itself", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const buildId = await stopBuildAtFix({ project });

    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  }, 120_000);

  it.each(["SIGINT", "SIGTERM"] as const)(
    "are gone after %s during a check",
    async (signal) => {
      const { project, planId, startedFile } = await _createHangingProject();
      const running = project.runBuild({
        args: [planId, "--non-interactive"],
      });
      await waitForFileExists({ filePath: startedFile, timeoutMs: 60_000 });
      process.kill(await _findBuildProcess(planId), signal);

      const buildId = findResumeId(readDeliveryFailure(await running));
      const { record } = await readBuild({ scope: project.scope, buildId });
      expect(record).toMatchObject({
        state: "stopped",
        isTreeSaved: true,
        stop: { stage: "starting run" },
      });
      expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
      expect(await findLiveProcessesByArgMarker(startedFile)).toEqual([]);
    },
    120_000,
  );
});
