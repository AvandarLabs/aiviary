import { runCheckpointGit } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import type {
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  DATE_TEST,
  DATE_TEST_SOURCE,
  EMPTY_REVIEW,
  createDeliveryProject,
  createWriteTurns,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";
import {
  createPublishSandbox,
  type PublishSandbox,
} from "./publishSandboxTestHelpers.ts";

/** A plan whose only task is proved by the only check. */
const _PROVED_TASKS: PlanTask[] = [
  {
    id: "T1",
    action: "Fix the date.",
    files: ["src/date.ts"],
    links: [
      { criterionId: "C1", checkId: "dates" },
      { criterionId: "C2", checkId: "dates" },
    ],
  },
];

/** A project with a GitHub remote that no command can really reach. */
export type HandoffProject = {
  project: DeliveryProject;
  /** Stands in for GitHub, and refuses a run that could reach the real one. */
  sandbox: PublishSandbox;
  /** Runs one Git command in the project. */
  git: (...args: string[]) => Promise<string>;
  /** Runs a build command inside the sandbox. */
  run: (
    options: Readonly<Parameters<DeliveryProject["runBuild"]>[0]>,
  ) => Promise<RunCliResult>;
  /** Builds the plan without a person, and lets the review find nothing. */
  build: (...extraArgs: string[]) => Promise<RunCliResult>;
  /** Describes the refs, the index, and the checked-out branch. */
  readGitState: () => Promise<string>;
};

/** Gives the repository a GitHub remote that has the first commit. */
async function _addGitHubRemote(git: HandoffProject["git"]): Promise<void> {
  await git("remote", "add", "origin", "https://github.com/acme/demo.git");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await git(
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  );
}

/** Describes the refs, the index, and the checked-out branch. */
async function _readGitState(git: HandoffProject["git"]): Promise<string> {
  const parts = [
    await git("for-each-ref"),
    await git("symbolic-ref", "HEAD"),
    await git("rev-parse", "HEAD"),
    await git("ls-files", "--stage"),
  ];
  return parts.join("\n--\n");
}

/** Creates the function that runs a build command inside the sandbox. */
function _createSandboxedRun(
  options: Readonly<{
    project: Readonly<DeliveryProject>;
    sandbox: Readonly<PublishSandbox>;
  }>,
): HandoffProject["run"] {
  const { project, sandbox } = options;
  return async (runOptions) => {
    const env = { ...sandbox.env, ...runOptions.env };
    await sandbox.assertIsolated(env);
    return project.runBuild({ ...runOptions, env });
  };
}

type HandoffProjectOptions = {
  tracked: CliFixture[];
  hasRemote?: boolean;
  isGitRepo?: boolean;
  checks?: readonly Check[];
  /** Extra files of the first commit. */
  files?: Readonly<Record<string, string>>;
  uncommittedFiles?: Readonly<Record<string, string>>;
};

/** Creates a project whose finished build can become a pull request. */
export async function createHandoffProject(
  options: Readonly<HandoffProjectOptions>,
): Promise<HandoffProject> {
  const { hasRemote = true, isGitRepo = true, ...projectOptions } = options;
  const project = await createDeliveryProject({
    checks: [DATE_TEST],
    ...projectOptions,
    isGitRepo,
    tasks: _PROVED_TASKS,
    files: { "test/date.test.mjs": DATE_TEST_SOURCE, ...options.files },
  });
  const { root, project: folder } = project.fixture;
  const git: HandoffProject["git"] = (...args) => {
    return runCheckpointGit({ repositoryDirectory: folder, args });
  };
  if (isGitRepo && hasRemote) {
    await _addGitHubRemote(git);
  }
  const sandbox = await createPublishSandbox({
    root,
    project: folder,
    isGitRepo,
  });
  const run = _createSandboxedRun({ project, sandbox });
  return {
    project,
    sandbox,
    git,
    run,
    build: (...extraArgs) => {
      return run({
        args: [project.plan.runId, "--non-interactive", ...extraArgs],
        chatSteps: [
          ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
          ...EMPTY_REVIEW,
        ],
      });
    },
    readGitState: () => {
      return _readGitState(git);
    },
  };
}
