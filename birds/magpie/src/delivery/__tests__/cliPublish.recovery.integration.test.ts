import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import { assertCleanPtyTelemetry } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { Publication } from "../publish/publish.types.ts";
import {
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  INTERRUPT_MAGPIE,
  buildReadyProject,
  buildProjectPath,
  expectNothingPublished,
  runBareGit,
  createReadyBuild,
  expectPublishedOnce,
  getConfirmation,
  type ReadyBuild,
} from "./cliPublishTestHelpers.ts";

const _fixtures: CliFixture[] = [];
const _TIMEOUT_MS = 60_000;

/**
 * One finished build that every test publishes from the start.
 *
 * Building it takes much longer than publishing, and `reset()` puts back
 * everything that a publication changes.
 */
let _build: ReadyBuild;

beforeAll(async () => {
  _build = await buildReadyProject(_fixtures);
}, 120_000);

beforeEach(async () => {
  await _build.reset();
});

afterAll(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Changes the saved progress, as if Magpie had died at another point. */
async function _patchPublication(patch: Partial<Publication>): Promise<void> {
  const path = join(_build.recordFolder, "publication.json");
  const publication = JSON.parse(await readFile(path, "utf8")) as Publication;
  await writeFile(path, JSON.stringify({ ...publication, ...patch }));
}

describe("obstacles in Git and on GitHub", () => {
  it(
    "refuses a branch that somebody else made",
    async () => {
      const { branch } = _build.handoff;
      const { git, readGitState, sandbox } = _build.harness;
      await git("branch", branch);
      const before = await readGitState();
      expect(await _build.openAndStop()).toMatch(/already exists/);
      expect(await readGitState()).toBe(before);
      expect(await sandbox.readGhLog()).toEqual([]);

      await git("branch", "--delete", branch);
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "does not overwrite a branch of the remote",
    async () => {
      const { branch } = _build.handoff;
      const other = await _build.harness.git(
        "commit-tree",
        "-m",
        "Something else",
        "HEAD^{tree}",
      );
      const { bareDirectory } = _build.harness.sandbox;
      const refspec = `${other}:refs/heads/${branch}`;
      await _build.harness.git("push", "--quiet", bareDirectory, refspec);
      expect(await _build.openAndStop()).toMatch(
        /`git push` failed.*the push to origin may have arrived/,
      );
      expect(
        await runBareGit({ build: _build, args: ["rev-parse", branch] }),
      ).toBe(other);
      expect(await _build.harness.sandbox.readPullRequests()).toEqual([]);

      await runBareGit({
        build: _build,
        args: ["update-ref", "-d", `refs/heads/${branch}`],
      });
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "goes on after the remote rejected the push",
    async () => {
      const folder = join(_build.harness.sandbox.bareDirectory, "hooks");
      const hookPath = join(folder, "pre-receive");
      await mkdir(folder, { recursive: true });
      await writeFile(hookPath, "#!/bin/sh\nexit 1\n");
      await chmod(hookPath, 0o755);
      expect(await _build.openAndStop()).toMatch(/`git push` failed/);
      await expectNothingPublished(_build);
      await writeFile(hookPath, "#!/bin/sh\nexit 0\n");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "does not push to a remote that changed since",
    async () => {
      const { git } = _build.harness;
      await _build.writeHook("post-commit", INTERRUPT_MAGPIE);
      await _build.openAndStop();
      const setAddress = (name: string): Promise<string> => {
        const address = `https://github.com/acme/${name}.git`;
        return git("remote", "set-url", "origin", address);
      };
      await setAddress("other");
      expect(await _build.openAndStop()).toMatch(/remote origin does not lead/);
      await expectNothingPublished(_build);
      await setAddress("demo");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it.each(["fail-list", "fail-create", "lose-answer"] as const)(
    "goes on after gh with %s",
    async (mode) => {
      const { sandbox } = _build.harness;
      await sandbox.setGhMode(mode);
      const stderr = await _build.openAndStop();
      expect(stderr).toMatch(/`gh pr (?:list|create)` failed \(exit 1\)/);
      expect(stderr).toMatch(/it was pushed to origin/);
      await sandbox.setGhMode("normal");
      await _build.openAndFinish();
      const creations = (await sandbox.readGhLog()).filter(([, action]) => {
        return action === "create";
      });
      expect(creations).toHaveLength(mode === "fail-create" ? 2 : 1);
    },
    _TIMEOUT_MS,
  );

  it(
    "opens no second pull request from the same branch",
    async () => {
      const { sandbox } = _build.harness;
      const { branch, repository, title, body, isDraft } = _build.handoff;
      await sandbox.writePullRequests([
        {
          url: "https://github.com/acme/demo/pull/9",
          head: branch,
          base: "develop",
          repository,
          title,
          body,
          isDraft,
        },
      ]);
      expect(await _build.openAndStop()).toMatch(/pull\/9.*another base/);
      expect(await sandbox.readPullRequests()).toHaveLength(1);
    },
    _TIMEOUT_MS,
  );
});

describe("interruptions", () => {
  it.each<
    [string, string, RegExp, Partial<Publication> & { isPushed?: boolean }]
  >([
    [
      "the branch",
      "post-checkout",
      /without a new commit, nothing was pushed/,
      { branch: "started" },
    ],
    [
      "the commit",
      "post-commit",
      /with commit [0-9a-f]{12}, nothing was pushed/,
      { commit: { status: "started" } },
    ],
    [
      "the push",
      "pre-push",
      /it was pushed to origin, no pull request was opened/,
      { push: "started" },
    ],
  ])(
    "goes on after an interruption or a crash at %s",
    async (_name, hook, progress, unsavedProgress) => {
      // SIGINT lets the action finish, and stops before the next one.
      await _build.writeHook(hook, INTERRUPT_MAGPIE);
      const stderr = await _build.openAndStop();
      expect(stderr).toMatch(/Publishing was interrupted/);
      expect(stderr).toMatch(progress);
      expect(await _build.harness.sandbox.readPullRequests()).toEqual([]);
      await _build.writeHook(hook, "exit 0");
      // A crash can also hit between an action and its saved result.
      await _patchPublication(unsavedProgress);
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "stops before it opens a pull request",
    async () => {
      const { sandbox } = _build.harness;
      await sandbox.setGhMode("interrupt-list");
      expect(await _build.openAndStop()).toMatch(/Publishing was interrupted/);
      expect(await sandbox.readPullRequests()).toEqual([]);
      await sandbox.setGhMode("normal");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "still saves a pull request that opened meanwhile",
    async () => {
      await _build.harness.sandbox.setGhMode("interrupt-create");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "only saves the state if everything else is done",
    async () => {
      const buildPath = join(_build.recordFolder, "build.json");
      const readyBytes = await readFile(buildPath);
      await _build.openAndFinish();
      await writeFile(buildPath, readyBytes);
      await _build.openAndFinish();
      expect(await _build.harness.sandbox.readGhLog()).toHaveLength(2);
    },
    _TIMEOUT_MS,
  );
});

describe("a script on a terminal", () => {
  it(
    "is asked nothing by Git and gh with --non-interactive",
    async () => {
      await _build.writeHook(
        "pre-commit",
        'echo "prompts: $GIT_TERMINAL_PROMPT $GH_PROMPT_DISABLED" >&2',
      );
      const { harness, buildId, digest } = _build;
      const run = await harness.run({
        args: ["--resume", buildId, "--open-pr", digest, "--non-interactive"],
        ollamaUnavailable: true,
        pty: { steps: [] },
      });
      assertCleanPtyTelemetry(run);
      expect(run.stderr).toContain("prompts: 0 1");
      expect(readDeliveryResult(run).state).toBe("published");
      await expectPublishedOnce(_build);
    },
    _TIMEOUT_MS,
  );
});

describe("a build that is partly published", () => {
  it(
    "cannot be resumed once its commit exists",
    async () => {
      const { project, git } = _build.harness;
      await _build.writeHook("post-commit", INTERRUPT_MAGPIE);
      await _build.openAndStop();
      const resume = async (): Promise<string> => {
        const args = ["--resume", _build.buildId, "--non-interactive"];
        return readDeliveryFailure(
          await project.runBuild({ args, ollamaUnavailable: true }),
        );
      };
      expect(await resume()).toMatch(/already partly published.*--open-pr/s);
      await git("switch", "--quiet", "main");
      expect(await resume()).toMatch(/already partly published/);
      expect(await _build.openAndStop()).toMatch(
        /not checked out.*git switch/s,
      );
      await git("switch", "--quiet", _build.handoff.branch);
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it("keeps the files of a hook that rewrote them and rejected the commit", async () => {
    const { harness, buildId } = _build;
    const path = buildProjectPath({ build: _build, path: "src/date.ts" });
    await _build.writeHook(
      "pre-commit",
      "grep -q linted src/date.ts && exit 0\necho 'fixed and linted' > src/date.ts\nexit 1",
    );
    const advice = [
      "git switch main",
      "src/new.ts",
      "git reset -- <file>",
      `--resume ${buildId} --accept-changes`,
    ];
    const rejection = await _build.openAndStop();
    expect(rejection).toMatch(/`git commit` failed/);
    const refusal = await _build.openAndStop();
    expect(refusal).toMatch(/not the confirmed ones.*src\/date\.ts/);
    // Nothing is committed yet, so `git restore` would destroy the build's
    // work.
    expect(refusal).toMatch(/do not use `git restore`/i);
    [rejection, refusal].forEach((stderr) => {
      advice.forEach((part) => {
        expect(stderr).toContain(part);
      });
    });
    expect(await readFile(path, "utf8")).toBe("fixed and linted\n");

    await harness.git("switch", "--quiet", "main");
    await harness.git("reset", "--quiet", "--", "src/new.ts");
    const accepted = readDeliveryResult(
      await harness.run({
        args: ["--resume", buildId, "--accept-changes", "--non-interactive"],
      }),
    );
    const { digest, handoff } = getConfirmation(accepted);
    expect(digest).not.toBe(_build.digest);
    expect(handoff.branch).toBe(_build.handoff.branch);
    expect(await _build.openAndStop()).toMatch(/does not match/);
    const next = await createReadyBuild({ harness, result: accepted });
    readDeliveryResult(await next.open());
    await expectPublishedOnce(next);
  }, 120_000);
});
