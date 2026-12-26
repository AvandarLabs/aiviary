import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  makeWriteToolCallFromOptions,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import type { SavedPlan } from "../../planning/store/store.types.ts";
import { createPlanningScope } from "../../planning/workspace/workspaceHelpers.ts";
import type {
  CliFixture,
  CliPtyStep,
  RunCliOptions,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { DeliveryResult } from "../report/report.types.ts";
import { seedApprovedPlan } from "./deliveryTestHelpers.ts";

/** Check that fails until T1 wrote the test and T2 wrote the fix. */
export const DATE_TEST: Check = {
  id: "dates",
  command: "node test/date.test.mjs",
};

/** Source of a test that passes once `src/date.ts` holds the fix. */
export const DATE_TEST_SOURCE = `import { readFileSync } from "node:fs";
process.exit(readFileSync("src/date.ts", "utf8").includes("fixed") ? 0 : 1);
`;

/**
 * A test-first plan whose first task writes the check that the second fixes.
 */
export const TEST_FIRST_TASKS: PlanTask[] = [
  {
    id: "T1",
    action: "Write the failing date test.",
    files: ["test/date.test.mjs"],
    links: [{ criterionId: "C1", checkId: "dates" }],
  },
  {
    id: "T2",
    action: "Make the date test pass.",
    files: ["src/date.ts"],
    links: [
      { criterionId: "C1", checkId: "dates" },
      {
        criterionId: "C2",
        manual: { steps: "Read the message.", expected: "It names the date." },
      },
    ],
  },
];

/** A project with an approved plan, driven through the real CLI. */
export type DeliveryProject = {
  fixture: CliFixture;
  scope: WorkspaceScope;
  plan: SavedPlan;
  /** Runs `magpie --magpie-build <args>` with a scripted model. */
  runBuild: (
    options: Readonly<
      Omit<RunCliOptions, "handlers"> & { chatSteps?: ScriptedChatStep[] }
    >,
  ) => Promise<RunCliResult>;
};

type CreateDeliveryProjectOptions = {
  tracked: CliFixture[];
  checks?: readonly Check[];
  tasks?: readonly PlanTask[];
  isGitRepo?: boolean;
  /** Extra files by path relative to the project. */
  files?: Readonly<Record<string, string>>;
  /** Files that are written after the commit but before the plan. */
  uncommittedFiles?: Readonly<Record<string, string>>;
};

/** Commits every file of a new repository in the project. */
async function _commitProject(project: string): Promise<void> {
  await initCheckpointGitRepo(project);
  await runCheckpointGit({ repositoryDirectory: project, args: ["add", "."] });
  await runCheckpointGit({
    repositoryDirectory: project,
    args: ["commit", "-m", "source"],
  });
}

/** Writes files by their path relative to the project. */
async function _writeProjectFiles(
  options: Readonly<{
    project: string;
    files: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const { project, files } = options;
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      const filePath = join(project, path);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content);
    }),
  );
}

/** Creates a project whose date bug an approved plan wants to fix. */
export async function createDeliveryProject(
  options: Readonly<CreateDeliveryProjectOptions>,
): Promise<DeliveryProject> {
  const {
    tracked,
    checks = [DATE_TEST],
    tasks = TEST_FIRST_TASKS,
    isGitRepo = true,
    files = {},
    uncommittedFiles = {},
  } = options;
  const fixture = await createTrackedFixture({ tracked });
  const { project } = fixture;
  await _writeProjectFiles({
    project,
    files: {
      "src/date.ts": "return null\n",
      ...files,
    },
  });
  if (isGitRepo) {
    await _commitProject(project);
  }
  await _writeProjectFiles({ project, files: uncommittedFiles });
  const scope = await createPlanningScope({
    cwd: project,
    home: fixture.birdHome,
    create: true,
  });
  return {
    fixture,
    scope,
    plan: await seedApprovedPlan({ fixture: { scope }, checks, tasks }),
    runBuild: ({ args, chatSteps = [], ...runOptions }) => {
      return fixture.runCli({
        timeoutMs: 90_000,
        ...runOptions,
        args: ["--magpie-build", ...args],
        handlers: { chat: createScriptedChatHandler(chatSteps) },
      });
    },
  };
}

/** Answers the question about a finished build with its first answer. */
export const LEAVE_BUILD_STEP: CliPtyStep = {
  waitFor: "What should happen with this build?",
  delayMs: 200,
  send: "\r",
};

/** Turns of a reviewer that finds nothing, which ends the review. */
export const EMPTY_REVIEW: ScriptedChatStep[] = [
  createTextReplyStep('{"version":1,"findings":[]}'),
];

/** Creates the turns of a model that writes one file and then stops. */
export function createWriteTurns(
  options: Readonly<{ path: string; content: string }>,
): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeWriteToolCallFromOptions({ id: "call_write", ...options }),
    ),
    createTextReplyStep(`Wrote ${options.path}.`),
  ];
}

/** Creates the turns of a model that writes the failing date test for T1. */
export function createTestTurns(
  source: string = DATE_TEST_SOURCE,
): ScriptedChatStep[] {
  return createWriteTurns({ path: "test/date.test.mjs", content: source });
}

/** Requires a refusal or stop, and returns what it said. */
export function readDeliveryFailure(result: Readonly<RunCliResult>): string {
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  return result.stderr;
}

/** Returns the build ID that a stopped command tells the person to resume. */
export function findResumeId(stderr: string): string {
  const buildId = /--resume ([0-9a-f]{32})/.exec(stderr)?.[1];
  if (buildId === undefined) {
    throw new Error(`No build ID to resume in:\n${stderr}`);
  }
  return buildId;
}

/** Runs a new build whose T2 never makes its check pass, and returns its ID. */
export async function stopBuildAtFix(
  options: Readonly<{ project: DeliveryProject; testSource?: string }>,
): Promise<string> {
  const { project, testSource } = options;
  const claim = createTextReplyStep("Everything passes now.");
  const run = await project.runBuild({
    args: [project.plan.runId, "--non-interactive"],
    chatSteps: [
      ...createTestTurns(testSource),
      ...createWriteTurns({ path: "src/date.ts", content: "still wrong\n" }),
      claim,
      claim,
    ],
  });
  const stderr = readDeliveryFailure(run);
  expect(stderr).toMatch(/stopped at T2/);
  return findResumeId(stderr);
}

/** Reads the one JSON object that a successful command prints. */
export function readDeliveryResult(
  result: Readonly<RunCliResult>,
): DeliveryResult {
  expect(result.stderr).not.toContain("\u274c");
  expect(result.code).toBe(0);
  expect(result.stdout.endsWith("\n")).toBe(true);
  expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
  return JSON.parse(result.stdout) as DeliveryResult;
}

/** Reads a build with `--status`, which must not contact Ollama. */
export async function readBuildStatus(
  options: Readonly<{ project: DeliveryProject; buildId: string }>,
): Promise<DeliveryResult> {
  const result = await options.project.runBuild({
    args: ["--resume", options.buildId, "--status"],
    ollamaUnavailable: true,
  });
  expect(result.requests).toEqual([]);
  return readDeliveryResult(result);
}
