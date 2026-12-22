import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rm,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import { enumerate } from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { readCheckpointManifest } from "../storageHelpers/manifestStorageHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("capture observe and delta progress measurement", () => {
  it("rescan sees deletion after ignore rules change and preserves Git index", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeFile(join(fixture.cwd, "notes.tmp"), "draft\n", "utf8");

    const indexPath = join(fixture.cwd, ".git", "index");
    const indexBefore = await readFile(indexPath);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, ".gitignore"), "notes.tmp\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");

    await unlink(join(fixture.cwd, "notes.tmp"));
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toMatchObject({ deleted: 1 });
    expect(await readFile(indexPath)).toEqual(indexBefore);
  });

  it("ignores timestamps and identical rewrites, detects mode changes, additions, and zero net delta on revert", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const readmePath = join(fixture.cwd, "README.md");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const futureTime = new Date(Date.now() + 60_000);
    await utimes(readmePath, futureTime, futureTime);
    expect(await checkpoint.observe()).toBe("unchanged");

    await writeFile(readmePath, "initial\n", "utf8");
    expect(await checkpoint.observe()).toBe("unchanged");

    await chmod(readmePath, 0o755);
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    await chmod(readmePath, 0o644);
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await writeFile(readmePath, "edited\n", "utf8");
    await writeFile(join(fixture.cwd, "added.txt"), "new\n", "utf8");
    expect(await checkpoint.delta()).toEqual({
      added: 1,
      changed: 1,
      deleted: 0,
    });
    expect(await checkpoint.observe()).toBe("changed");

    await writeFile(readmePath, "initial\n", "utf8");
    await unlink(join(fixture.cwd, "added.txt"));
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  });

  it("reports changed and added progress for recreated tracked-absent files and plain-folder edits", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "plain.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    expect(await checkpoint.observe()).toBe("unchanged");
    await writeFile(join(fixture.cwd, "plain.txt"), "v2\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    const repoFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(repoFixture.cwd);
    await writeFile(join(repoFixture.cwd, "gone.txt"), "old\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: repoFixture.cwd,
      args: ["add", "gone.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: repoFixture.cwd,
      args: ["commit", "-m", "track gone"],
    });
    await unlink(join(repoFixture.cwd, "gone.txt"));

    const repoWorkspace = await createWorkspace({
      cwd: repoFixture.cwd,
      packageDir: repoFixture.packageDir,
    });
    const repoCheckpoint = await capture(repoWorkspace);
    expect(await repoCheckpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await writeFile(join(repoFixture.cwd, "gone.txt"), "restored\n", "utf8");
    expect(await repoCheckpoint.observe()).toBe("changed");
    expect(await repoCheckpoint.delta()).toEqual({
      added: 1,
      changed: 0,
      deleted: 0,
    });
  });

  it("returns unknown on scan failures and re-establishes observation before crediting changes across an unknown gap", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const blockedPath = join(fixture.cwd, "blocked.txt");
    await writeFile(blockedPath, "ok\n", "utf8");
    const originalMode = (await lstat(blockedPath)).mode & 0o777;

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, "README.md"), "edited-in-gap\n", "utf8");
    await chmod(blockedPath, 0o000);
    trackChmodRestore({ targetPath: blockedPath, mode: originalMode });

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await chmod(blockedPath, originalMode);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    expect(await checkpoint.observe()).toBe("unchanged");
    await writeFile(join(fixture.cwd, "README.md"), "edited-after\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
  });

  it("isolates subdirectory scope, linked worktrees, birdHome inside cwd, and survives launch cleanup", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);

    const subDirectory = join(fixture.cwd, "packages", "app");
    await mkdir(join(fixture.cwd, "packages", "sibling"), { recursive: true });
    await mkdir(subDirectory, { recursive: true });
    await writeFile(join(fixture.cwd, "root.txt"), "root\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling\n",
      "utf8",
    );
    await writeFile(join(subDirectory, "app.txt"), "v1\n", "utf8");
    await mkdir(join(subDirectory, "gone-dir"), { recursive: true });
    await writeFile(join(subDirectory, "gone-dir", "old.txt"), "old\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "."],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "nested scope"],
    });

    await rm(join(subDirectory, "gone-dir"), { recursive: true, force: true });
    await writeFile(join(subDirectory, "gone-dir"), "now a file\n", "utf8");

    const workspace = await createWorkspace({
      cwd: subDirectory,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, "root.txt"), "root-changed\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling-changed\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await rm(fixture.launchRoot, { recursive: true, force: true });
    const manifestAfterLaunchDelete = await readCheckpointManifest(
      checkpoint.directory,
    );
    expect(
      manifestAfterLaunchDelete.entries.find((entry) => {
        return entry.path === "gone-dir/old.txt";
      }),
    ).toEqual({ path: "gone-dir/old.txt", status: "absent" });

    const worktreeDir = join(fixture.root, "linked-wt");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["worktree", "add", "-b", "wt-branch", worktreeDir],
    });
    await mkdir(fixture.packageDir, { recursive: true });
    const wtWorkspace = await createWorkspace({
      cwd: worktreeDir,
      packageDir: fixture.packageDir,
    });
    const wtCheckpoint = await capture(wtWorkspace);
    await writeFile(join(worktreeDir, "README.md"), "wt-edit\n", "utf8");
    expect(await wtCheckpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });
    expect(await wtCheckpoint.observe()).toBe("changed");
    expect(await wtCheckpoint.observe()).toBe("unchanged");

    const embeddedFixture = await createCheckpointTempFixture();
    const embeddedBirdHome = join(embeddedFixture.cwd, "local-magpie-home");
    const embeddedPackageDir = join(embeddedBirdHome, "launch", "package");
    await mkdir(embeddedPackageDir, { recursive: true });
    await writeFile(join(embeddedFixture.cwd, "keep.txt"), "keep\n", "utf8");
    const embeddedWorkspace = await createWorkspace({
      cwd: embeddedFixture.cwd,
      packageDir: embeddedPackageDir,
    });
    const embeddedEnum = await enumerate(embeddedWorkspace);
    expect(embeddedEnum.paths).toEqual(["keep.txt"]);
    expect(embeddedEnum.omissions["protected"]).toBeGreaterThanOrEqual(1);
  });
});
