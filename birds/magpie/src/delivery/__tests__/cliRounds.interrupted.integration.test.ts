import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  assertCleanPtyTelemetry,
  findLiveProcessesByArgMarker,
} from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { createInterruptibleChatHandler } from "../../planning/__tests__/cliPlanningPtyFlowHelpers.ts";
import type {
  CliFixture,
  CliPtyStep,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { LOOP_END_REASONS } from "../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import {
  findResumeId,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";
import {
  BUILD_TURNS,
  BUILT_SOURCE,
  createBugFinding,
  createReviewTurns,
  createRoundsProject,
  createSourceTurns,
  expectSettled,
  findPrompts,
  readRecord,
} from "./cliRoundsTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _CTRL_C = "\u0003";

const _CLAIM = createTextReplyStep("The problem is gone.");

/** Waits until it is killed if `hold-<name>` exists beside the script. */
const _HOLD_SOURCE = `const { existsSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const holdIfAsked = (name) => {
  if (!existsSync(join(__dirname, "hold-" + name))) {
    return false;
  }
  writeFileSync(join(__dirname, "started-" + name), "");
  setTimeout(() => {}, 15000);
  return true;
};
`;

/** Command of a finding. It fails while the first bug is there. */
const _FINDING_SOURCE = `${_HOLD_SOURCE}if (!holdIfAsked("reproduce")) {
  process.exit(readFileSync("src/date.ts", "utf8").includes("bug one") ? 1 : 0);
}
`;

/** Creates a declared check that can only hold in the final run. */
function _buildLateSource(birdHome: string): string {
  return `${_HOLD_SOURCE}const builds = ${JSON.stringify(join(birdHome, "builds"))};
const [id] = readdirSync(builds).filter((name) => /^[0-9a-f]{32}$/.test(name));
const build = JSON.parse(readFileSync(join(builds, id, "build.json"), "utf8"));
if (build.rounds.at(-1)?.endReason !== undefined) {
  holdIfAsked("final");
}
`;
}

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Reads the source file of a project. */
async function _readSource(project: DeliveryProject): Promise<string> {
  return readFile(join(project.fixture.project, "src/date.ts"), "utf8");
}

/** Runs a build and presses Ctrl-C at `waitFor`. Returns the saved record. */
async function _interrupt(
  options: Readonly<{
    project: DeliveryProject;
    args: readonly string[];
    chatSteps?: ScriptedChatStep[];
    waitFor: Pick<CliPtyStep, "waitFor" | "waitForFile">;
    stage: string;
  }>,
): Promise<{ buildId: string; record: BuildRecord }> {
  const { project, args, chatSteps = [], waitFor, stage } = options;
  const { fixture } = project;
  const scripted = createScriptedChatHandler(chatSteps);
  const hanging = createInterruptibleChatHandler(
    join(fixture.root, "started-chat"),
  );
  const run = await fixture.runCli({
    args: ["--magpie-build", ...args],
    timeoutMs: 90_000,
    handlers: {
      chat: (request, context) => {
        return context.callIndex < chatSteps.length
          ? scripted(request, context)
          : hanging(request, context);
      },
    },
    pty: { steps: [{ ...waitFor, send: _CTRL_C }] },
  });
  assertCleanPtyTelemetry(run);
  const stderr = readDeliveryFailure(run);
  const buildId = findResumeId(stderr);
  const record = await readRecord({ project, buildId });
  expect(record).toMatchObject({
    state: "stopped",
    isTreeSaved: true,
    stop: { stage },
  });
  expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);
  return { buildId, record };
}

describe("Ctrl-C during the review", () => {
  it("goes on with the same stage after each interruption", async () => {
    const project = await createRoundsProject({
      tracked: _fixtures,
      extraChecks: [{ id: "late", command: "node ../late.cjs" }],
      files: { "../late.cjs": "", "../finding.cjs": _FINDING_SOURCE },
    });
    const { root, birdHome } = project.fixture;
    const inRoot = (name: string): string => {
      return join(root, name);
    };
    await writeFile(inRoot("late.cjs"), _buildLateSource(birdHome));
    const chatStarted = { waitForFile: inRoot("started-chat") };

    const { buildId, record: reviewing } = await _interrupt({
      project,
      args: [project.plan.runId],
      chatSteps: BUILD_TURNS,
      waitFor: chatStarted,
      stage: "review round 1",
    });
    expect(reviewing.rounds).toEqual([]);
    await rm(chatStarted.waitForFile);

    const args = ["--resume", buildId];
    await writeFile(inRoot("hold-reproduce"), "");
    const { record: reproducing } = await _interrupt({
      project,
      args,
      chatSteps: createReviewTurns([
        createBugFinding({
          bug: "bug one",
          overrides: { command: "node ../finding.cjs" },
        }),
      ]),
      waitFor: { waitForFile: inRoot("started-reproduce") },
      stage: "reproduce R1F1",
    });
    expect(reproducing.rounds[0]?.findings[0]?.status).toBe("proposed");
    await rm(inRoot("hold-reproduce"));

    // The model has written a working repair, but nobody has checked it.
    const partialSource = "fixed\n\nbug two\n";
    const { record: fixing } = await _interrupt({
      project,
      args,
      chatSteps: createSourceTurns(partialSource).slice(0, 1),
      waitFor: chatStarted,
      stage: "fix R1F1",
    });
    expect(fixing.rounds[0]?.findings[0]?.status).toBe("reproduced");
    expect(fixing.pendingUndo).toBeUndefined();
    expect(await _readSource(project)).toBe(partialSource);

    await writeFile(inRoot("hold-final"), "");
    const { record: finishing } = await _interrupt({
      project,
      args,
      waitFor: { waitForFile: inRoot("started-final") },
      stage: "final run",
    });
    expect(finishing.rounds[0]?.findings[0]).toMatchObject({
      status: "unverified",
      reason: expect.stringMatching(/may have repaired it.*is kept/),
    });
    await rm(inRoot("hold-final"));

    const finished = await project.runBuild({
      args: [...args, "--non-interactive"],
    });
    expect(readDeliveryResult(finished).state).toBe("ready");
    expect(finished.chatRequests).toEqual([]);
    expect(await _readSource(project)).toBe(partialSource);
    expectSettled(await readRecord({ project, buildId }));
  }, 300_000);

  it("finishes an undo before it stops", async () => {
    const project = await createRoundsProject({ tracked: _fixtures });
    const { buildId, record } = await _interrupt({
      project,
      args: [project.plan.runId],
      chatSteps: [
        ...BUILD_TURNS,
        ...createReviewTurns([createBugFinding({ bug: "bug one" })]),
        ...createSourceTurns("fixed\nstill bug one\n"),
        _CLAIM,
        _CLAIM,
      ],
      waitFor: { waitFor: "Undoing the fix of R1F1" },
      stage: "final run",
    });
    expect(record.pendingUndo).toBeUndefined();
    expect(record.rounds[0]?.findings[0]?.status).toBe("open");
    expect(await _readSource(project)).toBe(BUILT_SOURCE);

    const finished = await project.runBuild({
      args: ["--resume", buildId, "--non-interactive"],
    });
    const { state, report } = readDeliveryResult(finished);
    expect(state).toBe("ready");
    expect(report.reviewRounds[0]?.endReason).toBe(LOOP_END_REASONS.noKeptFix);
    expect(finished.chatRequests).toEqual([]);
    expectSettled(await readRecord({ project, buildId }));
  }, 180_000);
});

describe("an undo that fails", () => {
  it("prints manual steps, and goes on once they are done", async () => {
    const project = await createRoundsProject({
      tracked: _fixtures,
      files: { "../damage.cjs": "" },
    });
    const { root, birdHome, project: folder } = project.fixture;
    // Once the fix has written its file, this empties the newest snapshot.
    await writeFile(
      join(root, "damage.cjs"),
      `const { readFileSync, readdirSync, rmSync, statSync } = require("node:fs");
const { join } = require("node:path");
const guards = ${JSON.stringify(join(birdHome, "guards"))};
if (readFileSync("src/date.ts", "utf8").includes("broken")) {
  const [newest] = readdirSync(guards)
    .filter((name) => name.startsWith("run-"))
    .map((name) => join(guards, name))
    .sort((left, right) => statSync(right).birthtimeMs - statSync(left).birthtimeMs);
  for (const name of readdirSync(join(newest, "files"))) {
    rmSync(join(newest, "files", name));
  }
}
process.exit(1);
`,
    );
    const stopped = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...BUILD_TURNS,
        ...createReviewTurns([
          createBugFinding({
            bug: "bug one",
            overrides: { command: "node ../damage.cjs" },
          }),
        ]),
        ...createSourceTurns("fixed\nbroken\n"),
        _CLAIM,
        _CLAIM,
      ],
    });
    const stderr = readDeliveryFailure(stopped);
    const buildId = findResumeId(stderr);
    expect(stderr).toMatch(/stopped at undo R1F1/);
    expect(stderr).toMatch(/Put back src\/date\.ts with mode 0644/);
    expect(await _readSource(project)).toBe("fixed\nbroken\n");
    expect(findPrompts({ run: stopped, marker: "FIX_DATA=" })).toHaveLength(1);

    const { report } = await readBuildStatus({ project, buildId });
    expect(report.stop?.fix).toMatch(/Put back src\/date\.ts/);
    const args = ["--resume", buildId, "--non-interactive"];
    const again = await project.runBuild({ args });
    expect(readDeliveryFailure(again)).toMatch(/stopped at undo R1F1/);
    expect(again.requests).toEqual([]);

    await writeFile(join(folder, "src/date.ts"), BUILT_SOURCE);
    const finished = readDeliveryResult(await project.runBuild({ args }));
    expect(finished).toMatchObject({
      state: "ready",
      report: { findings: [{ status: "open" }], handEdits: [] },
    });
    expectSettled(await readRecord({ project, buildId }));
  }, 240_000);
});
