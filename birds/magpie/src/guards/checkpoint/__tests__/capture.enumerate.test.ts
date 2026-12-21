import { link, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { Workspace } from "../../safety/safety.types.ts";
import {
  enumerate,
  enumerateDetailed,
} from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  createNamedFifo,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("enumerate", () => {
  it("lists tracked, staged, dirty, tracked-absent, and untracked files while excluding ignored and special trees", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);

    await writeFile(join(fixture.cwd, ".gitignore"), "ignored.txt\n", "utf8");
    await writeFile(join(fixture.cwd, "deleted.txt"), "gone\n", "utf8");
    await writeFile(join(fixture.cwd, "staged.txt"), "staged\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", ".gitignore", "deleted.txt", "staged.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add tracked files"],
    });

    await unlink(join(fixture.cwd, "deleted.txt"));
    await writeFile(join(fixture.cwd, "staged.txt"), "dirty\n", "utf8");
    await writeFile(join(fixture.cwd, "untracked.txt"), "new\n", "utf8");
    await writeFile(join(fixture.cwd, "ignored.txt"), "skip me\n", "utf8");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n", "utf8");
    await writeFile(join(fixture.cwd, ".env.local"), "SECRET=2\n", "utf8");
    await writeFile(join(fixture.cwd, ".envrc"), "allowed\n", "utf8");
    await mkdir(join(fixture.cwd, ".ssh"), { recursive: true });
    await writeFile(join(fixture.cwd, ".ssh", "id_rsa"), "key\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
      "utf8",
    );
    await symlink("README.md", join(fixture.cwd, "link.txt"));

    const hardSource = join(fixture.root, "external-secret.txt");
    await writeFile(hardSource, "outside\n", "utf8");
    await link(hardSource, join(fixture.cwd, "hard-alias.txt"));

    const nestedRepo = join(fixture.cwd, "nested-repo");
    await initCheckpointGitRepo(nestedRepo);
    await writeFile(join(nestedRepo, "inner.txt"), "inner\n", "utf8");

    const brokenNested = join(fixture.cwd, "nested-gitfile");
    await mkdir(brokenNested, { recursive: true });
    await writeFile(join(brokenNested, ".git"), "gitdir: /nonexistent\n");
    await writeFile(join(brokenNested, "inside.txt"), "inside\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const result = await enumerate(workspace);

    expect(result.paths).toEqual([
      ".envrc",
      ".gitignore",
      "README.md",
      "deleted.txt",
      "staged.txt",
      "untracked.txt",
    ]);
    expect(result.omissions["protected"]).toBeGreaterThanOrEqual(3);
    expect(result.omissions["node_modules"]).toBe(1);
    expect(result.omissions["symlink"]).toBe(1);
    expect(result.omissions["hardlink"]).toBe(1);
    expect(result.omissions["nested-repo"]).toBe(2);
  });

  it("scopes enumeration to a subdirectory cwd inside a larger repository", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const subDirectory = join(fixture.cwd, "packages", "app");
    await mkdir(join(fixture.cwd, "packages", "sibling"), { recursive: true });
    await mkdir(subDirectory, { recursive: true });
    await writeFile(join(fixture.cwd, "root-only.txt"), "root\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling\n",
      "utf8",
    );
    await writeFile(join(subDirectory, "inside.txt"), "inside\n", "utf8");
    await writeFile(join(subDirectory, "absent.txt"), "gone\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "."],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "subdir setup"],
    });
    await unlink(join(subDirectory, "absent.txt"));
    await writeFile(join(subDirectory, "untracked.txt"), "extra\n", "utf8");

    const workspace = await createWorkspace({
      cwd: subDirectory,
      packageDir: fixture.packageDir,
    });
    const result = await enumerate(workspace);

    expect(result.paths).toEqual(["absent.txt", "inside.txt", "untracked.txt"]);
  });

  it("walks confirmed plain folders without applying gitignore and excludes links, special files, and nested repos", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, ".gitignore"), "kept.log\n", "utf8");
    await writeFile(join(fixture.cwd, "kept.log"), "plain folder keeps me\n");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=plain\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "dep"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "dep", "a.js"),
      "1\n",
      "utf8",
    );
    await symlink("kept.log", join(fixture.cwd, "sym.log"));
    await createNamedFifo(join(fixture.cwd, "pipe.fifo"));

    const nestedRepo = join(fixture.cwd, "child-repo");
    await initCheckpointGitRepo(nestedRepo);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    expect(workspace.git.status).toBe("none");

    const result = await enumerate(workspace);
    expect(result.paths).toEqual([".gitignore", "kept.log"]);
    expect(result.omissions["protected"]).toBe(1);
    expect(result.omissions["node_modules"]).toBe(1);
    expect(result.omissions["symlink"]).toBe(1);
    expect(result.omissions["special"]).toBe(1);
    expect(result.omissions["nested-repo"]).toBe(1);
  });

  it("aborts on missing or malformed Git without falling back to plain walk", async () => {
    const malformedFixture = await createCheckpointTempFixture();
    await writeFile(
      join(malformedFixture.cwd, ".git"),
      "gitdir: /nonexistent/malformed/gitdir\n",
      "utf8",
    );
    await writeFile(join(malformedFixture.cwd, "a.txt"), "data\n", "utf8");

    const malformedWorkspace = await createWorkspace({
      cwd: malformedFixture.cwd,
      packageDir: malformedFixture.packageDir,
    });
    expect(malformedWorkspace.git.status).toBe("error");
    await expect(enumerate(malformedWorkspace)).rejects.toThrow(/git/i);

    const missingGitFixture = await createCheckpointTempFixture();
    await writeFile(join(missingGitFixture.cwd, "a.txt"), "data\n", "utf8");
    const plainWorkspace = await createWorkspace({
      cwd: missingGitFixture.cwd,
      packageDir: missingGitFixture.packageDir,
    });
    const brokenGitWorkspace: Workspace = {
      ...plainWorkspace,
      git: { status: "error", reason: "git binary missing" },
    };
    await expect(enumerate(brokenGitWorkspace)).rejects.toThrow(/git/i);

    await expect(
      enumerateDetailed({
        workspace: plainWorkspace,
        discoverGitRootsFunction: () => {
          return Promise.resolve({
            status: "error",
            reason: "git unavailable on PATH",
          });
        },
      }),
    ).rejects.toThrow(/git/i);

    const repoFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(repoFixture.cwd);
    const repoWorkspace = await createWorkspace({
      cwd: repoFixture.cwd,
      packageDir: repoFixture.packageDir,
    });
    await expect(
      enumerateDetailed({ workspace: repoWorkspace, gitEnv: { PATH: "" } }),
    ).rejects.toThrow();
  });

  it("aborts on unsafe symlinked parent directory for a tracked path", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", "data.txt"), "safe\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "sub/data.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add sub"],
    });

    const outsideDir = join(fixture.root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "data.txt"), "outside secret\n", "utf8");
    await rm(join(fixture.cwd, "sub"), { recursive: true, force: true });
    await symlink(outsideDir, join(fixture.cwd, "sub"));

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    await expect(enumerate(workspace)).rejects.toThrow(/symlink|unsafe/i);
  });

  it("aborts on case-insensitive path collisions in Git index", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    await writeFile(join(fixture.cwd, "Case.txt"), "v1\n", "utf8");
    const blobHash = await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["hash-object", "-w", "Case.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blobHash},Case.txt`,
      ],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blobHash},case.txt`,
      ],
    });

    await expect(
      enumerate({ ...workspace, isCaseInsensitive: true }),
    ).rejects.toThrow(/collision/i);
  });
});
