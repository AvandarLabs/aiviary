import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createToolCallStep,
  makeBashToolCallFromOptions,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  assertCleanPtyTelemetry,
  findLiveProcessesByArgMarker,
} from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type {
  CliFixture,
  CliPtyStep,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { DeliveryResult } from "../report/report.types.ts";
import {
  EMPTY_REVIEW,
  LEAVE_BUILD_STEP,
  createWriteTurns,
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  createHandoffProject,
  type HandoffProject,
} from "./cliHandoffTestHelpers.ts";
import { getConfirmation } from "./cliPublishTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _ENTER = "\r";
const _ESCAPE = "\u001b";
const _CTRL_C = "\u0003";
const _DOWN = "\u001b[B";

/** Ignored folders that the model wants to delete, one question each. */
const _SCRATCH_FOLDERS = ["enter", "escape", "ctrl-c", "timeout", "allow"];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Waits for the question about a risky command, and answers it. */
function _answerConsent(send?: string): CliPtyStep {
  return { waitFor: "Allow this command?", delayMs: 200, send };
}

/** Waits for the question about a finished build, and moves down the menu. */
function _moveInOffer(send: string): CliPtyStep {
  return { ...LEAVE_BUILD_STEP, send };
}

/** Creates the turns of a model that deletes folders and fixes the date. */
function _createDeletingTurns(): ScriptedChatStep[] {
  return [
    ..._SCRATCH_FOLDERS.map((folder) => {
      return createToolCallStep(
        makeBashToolCallFromOptions({
          id: `call_${folder}`,
          command: `rm -rf scratch/${folder}`,
        }),
      );
    }),
    ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
    ...EMPTY_REVIEW,
  ];
}

/** Lists the scratch folders that still exist. */
async function _listScratchFolders(harness: HandoffProject): Promise<string[]> {
  const { project } = harness.project.fixture;
  const folders = await Promise.all(
    _SCRATCH_FOLDERS.map((folder) => {
      return access(join(project, "scratch", folder)).then(
        () => {
          return [folder];
        },
        () => {
          return [];
        },
      );
    }),
  );
  return folders.flat();
}

/** Requires that no Git command and no `gh` ran, and that no ref moved. */
async function _expectUntouched(
  options: Readonly<{ harness: HandoffProject; gitStateBefore: string }>,
): Promise<void> {
  const { harness, gitStateBefore } = options;
  expect(await harness.readGitState()).toBe(gitStateBefore);
  expect(await harness.sandbox.readGitCommands()).toEqual([]);
  expect(await harness.sandbox.readGhLog()).toEqual([]);
}

/** Replaces IDs, times, and folders, which differ in every build. */
function _hideRunDetails(
  options: Readonly<{
    harness: HandoffProject;
    result: Readonly<DeliveryResult>;
  }>,
): unknown {
  const { harness, result } = options;
  const { buildId, planId, handoff, handoffSha256 } = result;
  const { root } = harness.project.fixture;
  const names: ReadonlyArray<[string | undefined, string]> = [
    [root, "<root>"],
    [buildId, "<build>"],
    [buildId.slice(0, 8), "<short build>"],
    [planId, "<plan>"],
    [handoffSha256, "<digest>"],
    [handoff?.head, "<head>"],
  ];
  const text = names.reduce((current, [value, name]) => {
    return value === undefined ? current : current.replaceAll(value, name);
  }, JSON.stringify(result));
  return JSON.parse(
    text
      .replaceAll(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>")
      .replaceAll(/run-[0-9a-f-]+/g, "run-<id>"),
  );
}

/** Requires that a terminal and flags led to the same JSON. */
function _expectSameResult(
  options: Readonly<{
    onTerminal: Readonly<{ harness: HandoffProject; run: RunCliResult }>;
    withFlags: Readonly<{ harness: HandoffProject; run: RunCliResult }>;
  }>,
): void {
  const { onTerminal, withFlags } = options;
  const [terminalResult, flagResult] = [onTerminal, withFlags].map(
    ({ harness, run }) => {
      return _hideRunDetails({ harness, result: readDeliveryResult(run) });
    },
  );
  expect(terminalResult).toEqual(flagResult);
}

/** Creates a project with ignored folders that a model can ask to delete. */
function _createScratchProject(): Promise<HandoffProject> {
  const scratchFiles = _SCRATCH_FOLDERS.map((folder) => {
    return [`scratch/${folder}/note.txt`, "scratch\n"];
  });
  return createHandoffProject({
    tracked: _fixtures,
    files: { ".gitignore": "scratch/\n", ...Object.fromEntries(scratchFiles) },
  });
}

describe("a whole build on a terminal", () => {
  it("asks about each risky command, then leaves or closes the build", async () => {
    const harness = await _createScratchProject();
    const gitState = await harness.readGitState();
    const run = await harness.run({
      args: [harness.project.plan.runId],
      chatSteps: _createDeletingTurns(),
      timeoutMs: 200_000,
      pty: {
        steps: [
          _answerConsent(_ENTER),
          _answerConsent(_ESCAPE),
          _answerConsent(_CTRL_C),
          _answerConsent(),
          { waitFor: "Nobody answered in time" },
          _answerConsent(_DOWN),
          { waitFor: "❯ Allow", send: _ENTER },
          LEAVE_BUILD_STEP,
        ],
      },
    });

    assertCleanPtyTelemetry(run);
    expect(run.stderr).toContain("❯ Leave as is");
    const { buildId, state } = readDeliveryResult(run);
    expect(state).toBe("ready");
    expect(await _listScratchFolders(harness)).toEqual([
      "enter",
      "escape",
      "ctrl-c",
      "timeout",
    ]);
    expect(await findLiveProcessesByArgMarker(buildId)).toEqual([]);

    const flagHarness = await _createScratchProject();
    const flagRun = await flagHarness.run({
      args: [flagHarness.project.plan.runId, "--non-interactive"],
      chatSteps: _createDeletingTurns(),
    });
    expect(await _listScratchFolders(flagHarness)).toEqual(_SCRATCH_FOLDERS);
    _expectSameResult({
      onTerminal: { harness, run },
      withFlags: { harness: flagHarness, run: flagRun },
    });

    const closed = await harness.run({
      args: ["--resume", buildId],
      ollamaUnavailable: true,
      pty: {
        steps: [
          _moveInOffer(`${_DOWN}${_DOWN}`),
          { waitFor: "❯ Close without a pull request", send: _ENTER },
        ],
      },
    });
    assertCleanPtyTelemetry(closed);
    const flagClosed = await flagHarness.run({
      args: ["--resume", readDeliveryResult(flagRun).buildId, "--close"],
      ollamaUnavailable: true,
    });
    expect(readDeliveryResult(closed).state).toBe("closed");
    _expectSameResult({
      onTerminal: { harness, run: closed },
      withFlags: { harness: flagHarness, run: flagClosed },
    });
    await _expectUntouched({ harness, gitStateBefore: gitState });
  }, 300_000);

  it("opens a draft of accepted hand edits, like the flags do", async () => {
    const createEditedBuild = async (): Promise<{
      harness: HandoffProject;
      gitState: string;
      resume: readonly string[];
    }> => {
      const harness = await createHandoffProject({
        tracked: _fixtures,
        uncommittedFiles: { "notes.txt": "mine\n" },
      });
      const gitState = await harness.readGitState();
      const { buildId } = readDeliveryResult(await harness.build());
      const { project } = harness.project.fixture;
      await writeFile(join(project, "src/date.ts"), "fixed by hand\n");
      return { harness, gitState, resume: ["--resume", buildId] };
    };

    const { harness, gitState, resume } = await createEditedBuild();
    const runOnTerminal = (steps: CliPtyStep[]): Promise<RunCliResult> => {
      return harness.run({ args: resume, pty: { steps } });
    };
    const waitForEdits: CliPtyStep = { waitFor: "❯ Stop here", delayMs: 200 };
    const refused = await runOnTerminal([{ ...waitForEdits, send: _ENTER }]);
    assertCleanPtyTelemetry(refused);
    const refusal = readDeliveryFailure(refused);
    expect(refusal).toMatch(/changed\s+src\/date\.ts/);
    await _expectUntouched({ harness, gitStateBefore: gitState });

    const opened = await runOnTerminal([
      { ...waitForEdits, send: _DOWN },
      { waitFor: "❯ Accept these changes", send: _ENTER },
      _moveInOffer(_DOWN),
      { waitFor: "❯ Open draft pull request", send: _ENTER },
    ]);
    assertCleanPtyTelemetry(opened);
    expect(readDeliveryResult(opened).state).toBe("published");

    const flags = await createEditedBuild();
    const runWithFlags = (...args: string[]): Promise<RunCliResult> => {
      return flags.harness.run({ args: [...flags.resume, ...args] });
    };
    expect(readDeliveryFailure(await runWithFlags())).toMatch(
      /changed\s+src\/date\.ts/,
    );
    const accepted = readDeliveryResult(await runWithFlags("--accept-changes"));
    await _expectUntouched({
      harness: flags.harness,
      gitStateBefore: flags.gitState,
    });
    const { digest } = getConfirmation(accepted);
    const flagOpened = await runWithFlags("--open-pr", digest);

    _expectSameResult({
      onTerminal: { harness, run: opened },
      withFlags: { harness: flags.harness, run: flagOpened },
    });
    const [pullRequest, ...others] = await harness.sandbox.readPullRequests();
    const [flagPullRequest] = await flags.harness.sandbox.readPullRequests();
    expect(others).toEqual([]);
    expect(pullRequest).toMatchObject({ isDraft: true });
    expect(pullRequest).toEqual({
      ...flagPullRequest,
      head: pullRequest?.head,
    });
  }, 300_000);
});
