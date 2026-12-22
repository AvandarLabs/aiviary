import { link, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  createNamedFifo,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { assertPlanTargets, createPlanningScope } from "../workspaceHelpers.ts";
import { writeDatesFixtureFile } from "./workspaceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("assertPlanTargets live target validation", () => {
  it("accepts existing eligible files and new paths under safe real ancestors", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, "deleted.txt"), "old\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts", "deleted.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "track fixtures"],
    });
    await unlink(join(fixture.cwd, "deleted.txt"));

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "targets-home"),
      create: true,
    });

    await expect(
      assertPlanTargets({
        scope,
        files: [
          "src/date.ts",
          "test/date.test.ts",
          "src/nested/deep/newFile.ts",
          "deleted.txt",
        ],
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects links, protected components, gitignored existing files, nested repos, and non-directory parents", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, ".gitignore"), "ignored.txt\n", "utf8");
    await writeFile(join(fixture.cwd, "ignored.txt"), "skip\n", "utf8");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n", "utf8");
    await symlink("src/date.ts", join(fixture.cwd, "link.ts"));

    const outsideDir = join(fixture.root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "a.ts"), "outside\n", "utf8");
    await symlink(outsideDir, join(fixture.cwd, "symdir"));

    const hardSource = join(fixture.root, "hard-source.ts");
    await writeFile(hardSource, "shared\n", "utf8");
    await link(hardSource, join(fixture.cwd, "hardlink.ts"));

    await createNamedFifo(join(fixture.cwd, "pipe.fifo"));

    const nestedRepo = join(fixture.cwd, "nested-repo");
    await initCheckpointGitRepo(nestedRepo);

    const nestedGitfile = join(fixture.cwd, "nested-gitfile");
    await mkdir(nestedGitfile, { recursive: true });
    await writeFile(join(nestedGitfile, ".git"), "gitdir: /nonexistent\n");

    const nestedBare = join(fixture.cwd, "nested-bare");
    await mkdir(nestedBare, { recursive: true });
    await runCheckpointGit({
      repositoryDirectory: nestedBare,
      args: ["init", "--bare"],
    });

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "reject-targets-home"),
      create: true,
    });

    // Positive control: valid targets pass in this exact fixture.
    await expect(
      assertPlanTargets({
        scope,
        files: ["src/date.ts", "src/date.ts", "src/new-valid.ts"],
      }),
    ).resolves.toBeUndefined();

    const invalidTargets = [
      "link.ts",
      "symdir/a.ts",
      "symdir/new.ts",
      "hardlink.ts",
      "src",
      "pipe.fifo",
      "src/date.ts/child.ts",
      "pipe.fifo/child.ts",
      "ignored.txt",
      ".env",
      "sub/.env.local",
      ".git/config",
      ".ssh/id_rsa",
      "node_modules/pkg/index.js",
      "nested-repo/README.md",
      "nested-repo/new.ts",
      "nested-gitfile/new.ts",
      "nested-bare/new.ts",
      "../escape.ts",
      "/etc/passwd",
      "@src/date.ts",
    ];

    for (const invalidTarget of invalidTargets) {
      await expect(
        assertPlanTargets({ scope, files: [invalidTarget] }),
        `expected target rejection for ${invalidTarget}`,
      ).rejects.toThrow();
    }

    await expect(assertPlanTargets({ scope, files: [] })).rejects.toThrow();

    if (scope.isCaseInsensitive) {
      await expect(
        assertPlanTargets({ scope, files: ["SRC/date.ts"] }),
      ).rejects.toThrow();
      await expect(
        assertPlanTargets({ scope, files: ["src/DATE.ts"] }),
      ).rejects.toThrow();
      await expect(
        assertPlanTargets({ scope, files: ["src/New.ts", "src/new.ts"] }),
      ).rejects.toThrow(/collision/i);
    }
  });

  it("accepts valid existing and new targets and rejects symlinks in plain folders without Git", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeDatesFixtureFile(fixture.cwd);
    await symlink("src/date.ts", join(fixture.cwd, "plain-link.ts"));
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plain-targets-home"),
      create: true,
    });

    await expect(
      assertPlanTargets({
        scope,
        files: ["src/date.ts", "src/brand-new/file.ts"],
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertPlanTargets({ scope, files: ["plain-link.ts"] }),
    ).rejects.toThrow();
    await expect(
      assertPlanTargets({ scope, files: ["src/date.ts/child.ts"] }),
    ).rejects.toThrow();
  });
});
