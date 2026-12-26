import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import { assertCleanPtyTelemetry } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readDeliveryResult } from "./cliDeliveryTestHelpers.ts";
import { createHandoffProject } from "./cliHandoffTestHelpers.ts";
import {
  buildReadyProject,
  createReadyBuild,
  expectPublishedOnce,
} from "./cliPublishTestHelpers.ts";

const _fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

describe("the sandbox of these tests", () => {
  it("runs nothing that could reach the real GitHub", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const { git, run, sandbox } = harness;
    const start = (env: Readonly<Record<string, string>>): Promise<unknown> => {
      return run({ args: ["--help"], env, ollamaUnavailable: true });
    };
    const { PATH: privatePath = "" } = sandbox.env;
    const otherBin = join(harness.project.fixture.root, "other-bin");
    await mkdir(otherBin);
    await writeFile(join(otherBin, "gh"), "#!/bin/sh\nexit 1\n");
    await chmod(join(otherBin, "gh"), 0o755);

    await expect(start({ PATH: `${otherBin}:${privatePath}` })).rejects.toThrow(
      /would not run the stub gh/,
    );
    await expect(start({ PATH: `${privatePath}:${otherBin}` })).rejects.toThrow(
      /would not run the stub gh/,
    );
    await expect(start({ PATH: "/usr/bin:/bin" })).rejects.toThrow(/none/);
    await expect(start({ GIT_ALLOW_PROTOCOL: "https" })).rejects.toThrow(
      /Git transport/,
    );
    await git("remote", "add", "real", "https://gitlab.example.test/a/b.git");
    await expect(start({})).rejects.toThrow(/could push to https:/);
    await git("remote", "remove", "real");
    await expect(start({})).resolves.toMatchObject({ code: 0 });
  }, 60_000);
});

describe("publishing a confirmed build", () => {
  it("makes one branch, commit, push, and pull request", async () => {
    const build = await buildReadyProject(_fixtures);
    const { harness, handoff } = build;
    const { sandbox } = harness;
    const run = await build.open();
    const result = readDeliveryResult(run);

    expect(run.requests).toEqual([]);
    expect(result).toMatchObject({
      state: "published",
      report: { pullRequestUrl: "https://github.com/acme/demo/pull/1" },
    });
    expect(result.nextCommand).toBeUndefined();
    expect(run.stderr).toContain("https://github.com/acme/demo/pull/1");
    await expectPublishedOnce(build);
    expect(handoff.files).toMatchObject([
      { path: "src/date.ts", change: "changed" },
      { path: "src/new.ts", change: "added" },
    ]);
    expect(await harness.git("status", "--porcelain")).toBe("");
    expect(await harness.git("log", "-1", "--format=%B")).toBe(handoff.title);

    const actions = (await sandbox.readGitCommands()).map(([name]) => {
      return name;
    });
    expect(actions).toEqual(["switch", "add", "commit", "push"]);
    const [list, create, ...otherCalls] = await sandbox.readGhLog();
    expect(list?.slice(0, 2)).toEqual(["pr", "list"]);
    expect(create?.slice(0, 2)).toEqual(["pr", "create"]);
    expect(create).not.toContain("--draft");
    expect(otherCalls).toEqual([]);

    // A second run finds it published and does nothing more.
    expect(await build.openAndStop()).toMatch(/already published/);
    expect(await sandbox.readGhLog()).toHaveLength(2);
  }, 120_000);

  it("commits unusual files exactly, and leaves staged ones staged", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      files: {
        "old name.txt": "moved\n",
        "gone.txt": "gone\n",
        "run.sh": "\n",
      },
      uncommittedFiles: { "notes.txt": "staged, then edited\n" },
    });
    const { project: folder, root } = harness.project.fixture;
    await writeFile(join(root, "staged.txt"), "staged\n");
    const blob = await harness.git(
      "hash-object",
      "-w",
      join(root, "staged.txt"),
    );
    await harness.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},notes.txt`,
    );
    const built = readDeliveryResult(await harness.build());
    await _changeByHand(folder);
    const accepted = readDeliveryResult(
      await harness.run({
        args: [
          "--resume",
          built.buildId,
          "--accept-changes",
          "--non-interactive",
        ],
      }),
    );
    const build = await createReadyBuild({ harness, result: accepted });
    expect(build.handoff).toMatchObject({
      isDraft: true,
      leftOutPaths: ["notes.txt"],
    });
    const changes = build.handoff.files.map(({ change, path }) => {
      return `${change} ${path}`;
    });
    expect(changes.toSorted()).toEqual(
      [
        // As a pattern, this name would also commit `notes.txt`.
        "added *.txt",
        "added -n",
        "added :(top)x",
        "added a\nb.txt",
        "added new name.txt",
        "changed run.sh",
        "changed src/date.ts",
        "deleted gone.txt",
        "deleted old name.txt",
      ].toSorted(),
    );

    await build.openAndFinish();
    const { branch } = build.handoff;
    expect(await harness.git("ls-tree", branch, "run.sh")).toMatch(/^100755/);
    expect(await harness.git("diff", "--cached", "--name-only")).toBe(
      "notes.txt",
    );
    expect(await harness.git("show", ":notes.txt")).toBe("staged");
    expect(await harness.git("status", "--porcelain", "-z")).toBe(
      "AM notes.txt\0",
    );
    expect(await readFile(join(folder, "notes.txt"), "utf8")).toBe(
      "staged, then edited\n",
    );
    const [, create] = await harness.sandbox.readGhLog();
    expect(create).toContain("--draft");
  }, 180_000);

  it("publishes from the question on a terminal", async () => {
    const build = await buildReadyProject(_fixtures);
    const run = await build.harness.run({
      args: ["--resume", build.buildId],
      ollamaUnavailable: true,
      pty: {
        steps: [
          {
            waitFor: "What should happen with this build?",
            delayMs: 200,
            send: "\u001b[B",
          },
          { waitFor: "❯ Open pull request", send: "\r" },
        ],
      },
    });
    assertCleanPtyTelemetry(run);
    expect(readDeliveryResult(run).state).toBe("published");
    await expectPublishedOnce(build);
  }, 120_000);
});

/** Deletes, renames, and adds files with names that Git could misread. */
async function _changeByHand(folder: string): Promise<void> {
  await rm(join(folder, "gone.txt"));
  await rm(join(folder, "old name.txt"));
  await writeFile(join(folder, "new name.txt"), "moved\n");
  await writeFile(join(folder, "*.txt"), "star\n");
  await writeFile(join(folder, "-n"), "dash\n");
  await writeFile(join(folder, ":(top)x"), "magic\n");
  await writeFile(join(folder, "a\nb.txt"), "newline\n");
  await chmod(join(folder, "run.sh"), 0o755);
}
