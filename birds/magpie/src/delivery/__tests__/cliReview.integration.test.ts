import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  listGuardRunDirectories,
  makeBashToolCallFromOptions,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { buildConversationPreloadHref } from "../../planning/__tests__/planningConversationIntegrationHelpers.ts";
import { createPlanningScope } from "../../planning/workspace/workspaceHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { reproduceFindings } from "../review/reproduceFindings/reproduceFindings.ts";
import {
  buildReviewResponse,
  createRawFinding,
} from "../review/__tests__/reviewTestHelpers.ts";
import { runReview } from "../review/runReview/runReview.ts";
import { saveRound } from "../review/saveRound.ts";
import { closeConversation } from "../runDelivery/buildStopHelpers.ts";
import { openStageConversation } from "../runDelivery/openStageConversation.ts";
import {
  DATES_CHECK,
  createDeliveryContext,
} from "../runStep/__tests__/runStepTestHelpers.ts";
import { runStep } from "../runStep/runStep.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { STARTING_RUN_LABEL } from "../schedule/buildStageLabel.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import { createFinding, createRound } from "./buildRecordTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _SECRET = "TOKEN=do-not-show-this";

const _READ_DATE = makeReadToolCallFromOptions({
  id: "call_read",
  path: "src/date.ts",
});

/** Command that fails as long as the source still returns null. */
const _FAILING_COMMAND = `node -e 'process.exit(require("node:fs").readFileSync("src/date.ts", "utf8").includes("null") ? 1 : 0)'`;

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Creates a Git project with one source file and one ignored secret. */
async function _seedProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src/date.ts"), "return undefined\n");
  await writeFile(join(project, ".gitignore"), ".env\n");
  await writeFile(join(project, ".env"), `${_SECRET}\n`);
  await initCheckpointGitRepo(project);
  for (const args of [
    ["add", "."],
    ["commit", "-m", "source"],
  ]) {
    await runCheckpointGit({ repositoryDirectory: project, args });
  }
}

/**
 * Writes an entry that starts Magpie with the fixture's servers.
 *
 * The parent opens its children itself, so the test cannot pass `--import`.
 */
async function _writeEntry(fixture: CliFixture): Promise<string> {
  const preloadHref = await buildConversationPreloadHref({
    fixture,
    logName: "review-spawns.jsonl",
  });
  const entry = join(fixture.root, "magpie-entry.mjs");
  const mainHref = pathToFileURL(MAGPIE_MAIN_PATH).href;
  await writeFile(
    entry,
    `await import(${JSON.stringify(preloadHref)});\nawait import(${JSON.stringify(mainHref)});\n`,
  );
  return entry;
}

/** Takes the real snapshot of the start, then changes the source file. */
async function _buildChange(context: DeliveryContext): Promise<void> {
  const { scope } = context;
  const startTree = await captureTreeState({ scope });
  const conversation = await openStageConversation(context);
  await runStep({
    context,
    conversation,
    label: STARTING_RUN_LABEL,
    kind: "measurement",
    checks: [DATES_CHECK],
  });
  await closeConversation(conversation);
  await writeFile(join(scope.cwd, "src/date.ts"), "return null\n");
  const savedTree = await captureTreeState({ scope, retained: startTree });
  await context.save((record) => {
    return { ...record, startTree, savedTree, isTreeSaved: true };
  });
}

/** Creates a build with one change that waits for its review. */
async function _createHarness(
  chatSteps: Parameters<typeof createScriptedChatHandler>[0],
): Promise<{
  fixture: CliFixture;
  chat: ReturnType<typeof vi.fn>;
  context: DeliveryContext;
  lines: string[];
}> {
  const chat = vi.fn(createScriptedChatHandler(chatSteps));
  const fixture = await createTrackedFixture({
    tracked: _fixtures,
    handlers: { chat },
  });
  const { project, birdHome, home } = fixture;
  await _seedProject(project);
  const lines: string[] = [];
  const context: DeliveryContext = {
    ...(await createDeliveryContext({
      scope: await createPlanningScope({
        cwd: project,
        home: birdHome,
        create: true,
      }),
      entry: await _writeEntry(fixture),
      env: { PATH: process.env["PATH"], HOME: home, USERPROFILE: home },
    })),
    report: (line) => {
      lines.push(line);
    },
  };
  await _buildChange(context);
  return { fixture, chat, context, lines };
}

describe("a review with real children", () => {
  it("reproduces only the finding whose command really fails", async () => {
    const { chat, context, lines, fixture } = await _createHarness([
      createToolCallStep(_READ_DATE),
      createTextReplyStep(
        buildReviewResponse([
          createRawFinding({ command: _FAILING_COMMAND }),
          createRawFinding({ command: "node -e 'process.exit(0)'" }),
          createRawFinding({ command: "magpie-has-no-such-command" }),
        ]),
      ),
    ]);
    const { scope } = context;
    const treeBefore = await captureTreeState({ scope });
    const guardRuns = await listGuardRunDirectories(fixture.birdHome);
    const reviewed = await runReview({ context, round: 1 });

    // The reviewer changed no file and started neither a guard nor a check.
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual(guardRuns);
    expect(await captureTreeState({ scope })).toEqual(treeBefore);
    const round = await reproduceFindings({ context, round: reviewed });

    expect(
      round.findings.map((finding) => {
        return finding.status;
      }),
    ).toEqual(["reproduced", "unverified", "unverified"]);
    expect(round.findings[2]?.reason).toContain("exit 127");
    expect(context.getBuild().record.rounds).toEqual([round]);
    expect(lines.join("\n")).toMatch(/R1F1.*reproduced/);
    const labels = context.getBuild().record.steps.map((step) => {
      return step.label;
    });
    expect(labels.slice(1)).toEqual([
      "reproduce R1F1",
      "reproduce R1F2",
      "reproduce R1F3",
    ]);
    // The commands ran without any request to the model.
    expect(chat).toHaveBeenCalledTimes(2);
    const request = JSON.stringify(chat.mock.calls[0]?.[0]);
    expect(request).toContain("+return null");
    expect(request).toContain("-return undefined");
    expect(request).not.toContain(_SECRET);
  }, 120_000);

  it("gives the reviewer nothing to write or run with", async () => {
    const title = "\u001b[2J# Hostile **title**";
    const { chat, context, fixture } = await _createHarness([
      createToolBatchStep([
        _READ_DATE,
        makeWriteToolCallFromOptions({
          id: "call_write",
          path: "src/date.ts",
          content: "reviewer\n",
        }),
        makeBashToolCallFromOptions({
          id: "call_bash",
          command: "touch src/bash.txt",
        }),
        makeReadToolCallFromOptions({ id: "call_env", path: ".env" }),
      ]),
      createTextReplyStep(buildReviewResponse([createRawFinding({ title })])),
    ]);
    const { project, birdHome } = fixture;
    const guardRuns = await listGuardRunDirectories(birdHome);
    const round = await runReview({ context, round: 1 });

    expect(round).toMatchObject({
      status: "open",
      findings: [{ title, status: "proposed" }],
    });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(chat.mock.calls)).toContain("call_env");
    expect(JSON.stringify(chat.mock.calls)).not.toContain(_SECRET);
    expect(await readFile(join(project, "src/date.ts"), "utf8")).toBe(
      "return null\n",
    );
    expect(existsSync(join(project, "src/bash.txt"))).toBe(false);
    expect(await listGuardRunDirectories(birdHome)).toEqual(guardRuns);
  }, 120_000);

  it("leaves a refused command unverified, and stops at one that writes", async () => {
    const { context, fixture, lines } = await _createHarness([]);
    const marker = join(fixture.root, "outside.txt");
    const writeCommand = `node -e 'require("node:fs").writeFileSync("src/date.ts", "damaged"); process.exit(1)'`;
    const round = await saveRound({
      context,
      round: createRound({
        findings: [
          createFinding({
            id: "R1F1",
            status: "proposed",
            command: `touch '${marker}' && exit 1`,
          }),
          createFinding({
            id: "R1F2",
            status: "proposed",
            command: writeCommand,
          }),
        ],
      }),
    });
    await expect(reproduceFindings({ context, round })).rejects.toMatchObject({
      name: "BuildStopError",
      stop: {
        stage: "reproduce R1F2",
        reason: expect.stringContaining("src/date.ts"),
      },
    });

    expect(existsSync(marker)).toBe(false);
    const { rounds, startTree, savedTree } = context.getBuild().record;
    expect(rounds[0]?.findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(/denied/) },
      // A resume must not run this command again, or it would stop forever.
      { status: "unverified", reason: expect.stringMatching(/files changed/i) },
    ]);
    expect(lines.join("\n")).toMatch(/R1F1.*unverified/);
    // The build still knows its own files, so a resume shows the damage.
    expect(
      startTree && savedTree
        ? diffTreeStates({ before: startTree, after: savedTree })
        : [],
    ).toEqual([{ path: "src/date.ts", change: "changed" }]);
  }, 120_000);

  it.each([
    ["stages files", "git add -A\nexit 1\n", /git/i],
    [
      "puts a link in the place of a file",
      "rm src/date.ts\nln -s ../.gitignore src/date.ts\nexit 1\n",
      /./,
    ],
    ["kills the child", "kill -9 $PPID\nsleep 5\n", /./],
  ])(
    "stops and leaves unverified a command that %s",
    async (_name, script, reason) => {
      const { context, fixture } = await _createHarness([]);
      const scriptPath = join(fixture.root, "finding.sh");
      await writeFile(scriptPath, script);
      const round = await saveRound({
        context,
        round: createRound({
          findings: [
            createFinding({
              id: "R1F1",
              status: "proposed",
              command: `sh '${scriptPath}'`,
            }),
          ],
        }),
      });
      await expect(reproduceFindings({ context, round })).rejects.toMatchObject(
        {
          name: "BuildStopError",
          stop: {
            stage: "reproduce R1F1",
            reason: expect.stringMatching(reason),
          },
        },
      );
      expect(context.getBuild().record.rounds[0]?.findings).toMatchObject([
        { status: "unverified", reason: expect.stringMatching(reason) },
      ]);
    },
    120_000,
  );
});
