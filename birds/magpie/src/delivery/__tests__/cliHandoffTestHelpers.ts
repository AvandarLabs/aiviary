import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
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

/** A project with a GitHub remote and a `gh` that only writes a log. */
export type HandoffProject = {
  project: DeliveryProject;
  /** Runs one Git command in the project. */
  git: (...args: string[]) => Promise<string>;
  /** Runs a build command with the stub `gh` on `PATH`. */
  run: (
    options: Readonly<Parameters<DeliveryProject["runBuild"]>[0]>,
  ) => Promise<RunCliResult>;
  /** Builds the plan without a person, and lets the review find nothing. */
  build: (...extraArgs: string[]) => Promise<RunCliResult>;
  /** Returns the arguments of every call of `gh`. */
  readGhLog: () => Promise<string[]>;
  /** Describes the refs, the index, and the checked-out branch. */
  readGitState: () => Promise<string>;
};

/** Writes a `gh` that logs its arguments and does nothing else. */
async function _writeStubGh(root: string): Promise<string> {
  const folder = join(root, "stub-bin");
  await mkdir(folder);
  const path = join(folder, "gh");
  const logPath = join(root, "gh.log");
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\n`);
  await chmod(path, 0o755);
  return folder;
}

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

/** Creates a project whose finished build can become a pull request. */
export async function createHandoffProject(
  options: Readonly<{
    tracked: CliFixture[];
    hasRemote?: boolean;
    isGitRepo?: boolean;
    checks?: readonly Check[];
    uncommittedFiles?: Readonly<Record<string, string>>;
  }>,
): Promise<HandoffProject> {
  const { hasRemote = true, isGitRepo = true, ...projectOptions } = options;
  const project = await createDeliveryProject({
    checks: [DATE_TEST],
    ...projectOptions,
    isGitRepo,
    tasks: _PROVED_TASKS,
    files: { "test/date.test.mjs": DATE_TEST_SOURCE },
  });
  const { root, project: folder } = project.fixture;
  const git: HandoffProject["git"] = (...args) => {
    return runCheckpointGit({ repositoryDirectory: folder, args });
  };
  if (isGitRepo && hasRemote) {
    await _addGitHubRemote(git);
  }
  const stubFolder = await _writeStubGh(root);
  const env = {
    PATH: [stubFolder, process.env["PATH"] ?? ""].join(delimiter),
  };
  const run: HandoffProject["run"] = (runOptions) => {
    return project.runBuild({ env, ...runOptions });
  };
  return {
    project,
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
    readGhLog: async () => {
      const text = await readFile(join(root, "gh.log"), "utf8").catch(() => {
        return "";
      });
      return text.split("\n").filter(Boolean);
    },
    readGitState: async () => {
      const parts = [
        await git("for-each-ref"),
        await git("symbolic-ref", "HEAD"),
        await git("rev-parse", "HEAD"),
        await git("ls-files", "--stage"),
      ];
      return parts.join("\n--\n");
    },
  };
}
