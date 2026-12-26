import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import {
  createScriptedChatHandler,
  createTrackedFixture,
  makeWriteToolCallFromOptions,
} from "../../../guards/__tests__/cliGuardsHelpers.ts";
import {
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { buildConversationPreloadHref } from "../../../planning/__tests__/planningConversationIntegrationHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type {
  AskConsent,
  BuildConversation,
} from "../../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../../conversation/openBuildConversation.ts";
import { runStep } from "../runStep.ts";
import type {
  DeliveryContext,
  RunStepOptions,
  StepResult,
} from "../runStep.types.ts";
import { DATES_CHECK, createDeliveryContext } from "./runStepTestHelpers.ts";

type BuildHarness = {
  fixture: CliFixture;
  chat: ReturnType<typeof vi.fn>;
  context: DeliveryContext;
  conversation: BuildConversation;
  run: (request: Partial<RunStepOptions>) => Promise<StepResult>;
};

type WithBuildOptions = {
  chatSteps?: Parameters<typeof createScriptedChatHandler>[0];
  askConsent?: AskConsent;
  signal?: AbortSignal;
  isGitRepo?: boolean;
  test: (harness: BuildHarness) => Promise<void>;
};

/** Fixtures that a test file must close after each test. */
export const trackedFixtures: CliFixture[] = [];

/** Tool call with which the model fixes `src/date.ts`. */
export const FIX_DATE_CALL = makeWriteToolCallFromOptions({
  id: "call_fix",
  path: "src/date.ts",
  content: "fixed\n",
});

/** Creates a disposable project with one source file. */
async function _seedProject(
  options: Readonly<{ fixture: CliFixture; isGitRepo: boolean }>,
): Promise<void> {
  const { fixture, isGitRepo } = options;
  const { project } = fixture;
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n");
  if (isGitRepo) {
    await initCheckpointGitRepo(project);
    await runCheckpointGit({
      repositoryDirectory: project,
      args: ["add", "."],
    });
    await runCheckpointGit({
      repositoryDirectory: project,
      args: ["commit", "-m", "source"],
    });
  }
}

/** Opens a real build child that logs every process it starts. */
async function _openLoggedConversation(
  options: Readonly<{ fixture: CliFixture; context: DeliveryContext }>,
): Promise<BuildConversation> {
  const { fixture, context } = options;
  const { entry, scope, askConsent, signal, env } = context;
  const preloadHref = await buildConversationPreloadHref({
    fixture,
    logName: "build-spawns.jsonl",
  });
  return openBuildConversation({
    entry,
    scope,
    buildId: context.getBuild().record.buildId,
    askConsent,
    onProgress: () => {
      return undefined;
    },
    signal,
    env,
    spawnProcess: (command, args, spawnOptions) => {
      return spawn(command, ["--import", preloadHref, ...args], spawnOptions);
    },
  });
}

/** Creates a function that runs T2, unless its request says otherwise. */
function _createStepRunner(
  options: Readonly<Pick<BuildHarness, "context" | "conversation">>,
): BuildHarness["run"] {
  return (request) => {
    return runStep({
      ...options,
      label: "T2",
      kind: "model",
      checks: [DATES_CHECK],
      message: request.kind === "measurement" ? undefined : "Build T2.",
      ...request,
    });
  };
}

/** Runs `test` with a real build child, then requires that it is gone. */
export async function withBuild(
  options: Readonly<WithBuildOptions>,
): Promise<void> {
  const { chatSteps = [], askConsent, signal, isGitRepo = false } = options;
  const chat = vi.fn(createScriptedChatHandler(chatSteps));
  const fixture = await createTrackedFixture({
    tracked: trackedFixtures,
    handlers: { chat },
  });
  await _seedProject({ fixture, isGitRepo });
  const scope = await createPlanningScope({
    cwd: fixture.project,
    home: fixture.birdHome,
    create: true,
  });
  const context = await createDeliveryContext({
    scope,
    entry: MAGPIE_MAIN_PATH,
    signal,
    env: {
      PATH: process.env["PATH"],
      HOME: fixture.home,
      USERPROFILE: fixture.home,
    },
    askConsent,
  });
  const conversation = await _openLoggedConversation({ fixture, context });
  try {
    await options.test({
      fixture,
      chat,
      context,
      conversation,
      run: _createStepRunner({ context, conversation }),
    });
  } finally {
    await conversation.close().catch(() => {
      return undefined;
    });
  }
  expect(await findLiveProcessesByArgMarker(conversation.nonce)).toEqual([]);
}
