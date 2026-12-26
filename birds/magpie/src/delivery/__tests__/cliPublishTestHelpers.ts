import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { runCheckpointGit } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type {
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { Handoff } from "../handoff/handoff.types.ts";
import type { DeliveryResult } from "../report/report.types.ts";
import {
  EMPTY_REVIEW,
  createWriteTurns,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  createHandoffProject,
  type HandoffProject,
} from "./cliHandoffTestHelpers.ts";

/** A line of a Git hook that sends SIGINT to Magpie, the parent of Git. */
export const INTERRUPT_MAGPIE =
  'kill -INT "$(ps -o ppid= -p $PPID | tr -d " ")"; sleep 0.3';

/** Flags and commands that publishing must never use. */
const _FORBIDDEN_ARGUMENT =
  /^(?:-f|--force.*|--amend|--no-verify|-n|--delete|-d|-D|merge|--mirror|--all|--tags|\+.*)$/;

/** Files of the build that only a publication writes. */
const _PUBLICATION_FILES = [
  "publication.json",
  "commit-message.txt",
  "commit-paths.txt",
  "new-paths.txt",
  "pull-request.md",
];

/** A finished build with a confirmed pull request, ready to be published. */
export type ReadyBuild = {
  harness: HandoffProject;
  buildId: string;
  digest: string;
  handoff: Handoff;
  /** Folder with the private records of the build. */
  recordFolder: string;
  /** Runs `--open-pr` with the digest. */
  open: () => Promise<RunCliResult>;
  /** Runs `--open-pr`, requires a stop, and returns what it said. */
  openAndStop: () => Promise<string>;
  /** Runs `--open-pr`, and requires one commit, branch, and pull request. */
  openAndFinish: () => Promise<DeliveryResult>;
  /** Installs a Git hook in the project. */
  writeHook: (name: string, script: string) => Promise<void>;
  /** Puts Git, the files, and all records back to before publishing. */
  reset: () => Promise<void>;
};

/** Returns the hand-off and digest of a ready build. */
export function getConfirmation(
  result: Readonly<DeliveryResult>,
): Pick<ReadyBuild, "digest" | "handoff"> {
  const { handoff, handoffSha256: digest } = result;
  if (handoff === undefined || digest === undefined) {
    throw new Error(`Build ${result.buildId} has nothing to confirm.`);
  }
  return { handoff, digest };
}

/** Requires that the arguments of all commands hold nothing forbidden. */
async function _expectNoForbiddenArguments(
  harness: Readonly<HandoffProject>,
): Promise<void> {
  const commands = [
    ...(await harness.sandbox.readGitCommands()),
    ...(await harness.sandbox.readGhLog()),
  ];
  expect(commands.length).toBeGreaterThan(0);
  const forbidden = commands.flat().filter((argument) => {
    return _FORBIDDEN_ARGUMENT.test(argument);
  });
  expect(forbidden).toEqual([]);
}

/** Requires exactly one confirmed commit on one branch, here and there. */
async function _expectOneCommit(
  options: Readonly<Pick<ReadyBuild, "harness" | "handoff">>,
): Promise<void> {
  const { harness, handoff } = options;
  const { git, sandbox } = harness;
  const { branch, head, files } = handoff;
  const bareGit = (...args: string[]): Promise<string> => {
    return runCheckpointGit({
      repositoryDirectory: sandbox.bareDirectory,
      args,
    });
  };
  const listBranches = ["for-each-ref", "--format=%(refname:short)"];
  expect(await git(...listBranches, "refs/heads")).toBe(`${branch}\nmain`);
  expect(await bareGit(...listBranches)).toBe(branch);
  expect(await git("symbolic-ref", "--short", "HEAD")).toBe(branch);
  expect(await git("rev-list", "--parents", `main..${branch}`)).toBe(
    `${await bareGit("rev-parse", branch)} ${head}`,
  );
  const names = await git(
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    "-r",
    "-z",
    branch,
  );
  expect(names.split("\0").filter(Boolean).toSorted()).toEqual(
    files
      .map((file) => {
        return file.path;
      })
      .toSorted(),
  );
}

/** Requires one commit, one branch, and one pull request as confirmed. */
export async function expectPublishedOnce(
  options: Readonly<Pick<ReadyBuild, "harness" | "handoff" | "buildId">>,
): Promise<DeliveryResult> {
  const { harness, handoff, buildId } = options;
  const { repository, base, title, body, isDraft, branch } = handoff;
  await _expectOneCommit(options);
  const pullRequests = await harness.sandbox.readPullRequests();
  expect(pullRequests).toEqual([
    {
      url: expect.any(String),
      head: branch,
      repository,
      base,
      title,
      body,
      isDraft,
    },
  ]);
  await _expectNoForbiddenArguments(harness);
  const status = await readBuildStatus({ project: harness.project, buildId });
  expect(status).toMatchObject({
    state: "published",
    report: { pullRequestUrl: pullRequests[0]?.url },
  });
  return status;
}

/** Creates the function that undoes a whole publication. */
async function _createReset(
  options: Readonly<Pick<ReadyBuild, "harness" | "handoff" | "recordFolder">>,
): Promise<ReadyBuild["reset"]> {
  const { harness, handoff, recordFolder } = options;
  const { git, sandbox, project } = harness;
  const folder = project.fixture.project;
  const buildPath = join(recordFolder, "build.json");
  const handoffPath = join(recordFolder, "handoff.json");
  const configPath = join(folder, ".git", "config");
  const [buildBytes, handoffBytes, config, ...contents] = await Promise.all([
    readFile(buildPath),
    readFile(handoffPath),
    readFile(configPath),
    ...handoff.files.map((file) => {
      return file.change === "deleted"
        ? undefined
        : readFile(join(folder, file.path));
    }),
  ]);
  return async () => {
    await git("symbolic-ref", "HEAD", "refs/heads/main");
    await git("reset", "--quiet");
    await git("clean", "--force", "--quiet");
    await git("update-ref", "-d", `refs/heads/${handoff.branch}`);
    await writeFile(configPath, config ?? "");
    await rm(join(folder, ".git", "hooks"), { recursive: true, force: true });
    await Promise.all([
      ..._PUBLICATION_FILES.map((name) => {
        return rm(join(recordFolder, name), { force: true });
      }),
      ...handoff.files.map((file, index) => {
        const path = join(folder, file.path);
        const content = contents[index];
        return content === undefined ? rm(path) : writeFile(path, content);
      }),
    ]);
    await writeFile(buildPath, buildBytes ?? "");
    await writeFile(handoffPath, handoffBytes ?? "");
    await sandbox.reset();
  };
}

/** Describes a ready build with everything that a test does to it. */
export async function createReadyBuild(
  options: Readonly<{ harness: HandoffProject; result: DeliveryResult }>,
): Promise<ReadyBuild> {
  const { harness, result } = options;
  const { buildId } = result;
  const { digest, handoff } = getConfirmation(result);
  const { fixture } = harness.project;
  const recordFolder = join(fixture.birdHome, "builds", buildId);
  const open = (): Promise<RunCliResult> => {
    return harness.run({
      args: ["--resume", buildId, "--open-pr", digest],
      ollamaUnavailable: true,
    });
  };
  return {
    harness,
    buildId,
    digest,
    handoff,
    recordFolder,
    open,
    openAndStop: async () => {
      const run = await open();
      expect(run.requests).toEqual([]);
      return readDeliveryFailure(run);
    },
    openAndFinish: async () => {
      const opened = readDeliveryResult(await open());
      expect(opened).toEqual(
        await expectPublishedOnce({ harness, handoff, buildId }),
      );
      return opened;
    },
    writeHook: async (name, script) => {
      const folder = join(fixture.project, ".git", "hooks");
      const path = join(folder, name);
      await mkdir(folder, { recursive: true });
      await writeFile(path, `#!/bin/sh\n${script}\n`);
      await chmod(path, 0o755);
    },
    reset: await _createReset({ harness, handoff, recordFolder }),
  };
}

/** Builds a project that changes one file and adds another one. */
export async function buildReadyProject(
  tracked: CliFixture[],
): Promise<ReadyBuild> {
  const harness = await createHandoffProject({ tracked });
  const run = await harness.run({
    args: [harness.project.plan.runId, "--non-interactive"],
    chatSteps: [
      ...createWriteTurns({ path: "src/new.ts", content: "new\n" }).slice(0, 1),
      ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
      ...EMPTY_REVIEW,
    ],
  });
  return createReadyBuild({ harness, result: readDeliveryResult(run) });
}

/** Runs Git in the repository that receives the pushes. */
export function runBareGit(
  options: Readonly<{ build: ReadyBuild; args: string[] }>,
): Promise<string> {
  const { build, args } = options;
  const repositoryDirectory = build.harness.sandbox.bareDirectory;
  return runCheckpointGit({ repositoryDirectory, args });
}

/** Builds the path of a file in the project. */
export function buildProjectPath(
  options: Readonly<{ build: ReadyBuild; path: string }>,
): string {
  const { build, path } = options;
  return join(build.harness.project.fixture.project, path);
}

/** Requires that nothing left this computer. */
export async function expectNothingPublished(
  build: Readonly<ReadyBuild>,
): Promise<void> {
  expect(await runBareGit({ build, args: ["for-each-ref"] })).toBe("");
  expect(await build.harness.sandbox.readPullRequests()).toEqual([]);
}
