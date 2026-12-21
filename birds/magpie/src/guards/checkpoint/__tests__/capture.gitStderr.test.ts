import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import { createOmissionTracker } from "../enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerate } from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { validateGitListingStderr } from "../enumerateWorkspaceHelpers/gitStderrHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("capture Git stderr fail-closed handling", () => {
  it("rejects Git capture and returns unknown when an unignored subdirectory is unreadable", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const lockedDir = join(fixture.cwd, "locked");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, "secret.txt"), "hidden\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const runsBefore = await readdir(join(fixture.birdHome, "guards"));

    await chmod(lockedDir, 0o000);
    trackChmodRestore({ targetPath: lockedDir, mode: 0o700 });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(/unreadable|warning|git/i);
    expect(await readdir(join(fixture.birdHome, "guards"))).toEqual(runsBefore);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    const subFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(subFixture.cwd);
    const appDir = join(subFixture.cwd, "packages", "app");
    const appLocked = join(appDir, "locked");
    await mkdir(appLocked, { recursive: true });
    await writeFile(join(appLocked, "data.txt"), "x\n", "utf8");
    await chmod(appLocked, 0o000);
    trackChmodRestore({ targetPath: appLocked, mode: 0o700 });

    const subWorkspace = await createWorkspace({
      cwd: appDir,
      packageDir: subFixture.packageDir,
    });
    await expect(capture(subWorkspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );
  });

  it("allows unreadable excluded directories in Git repos while rejecting unreadable .gitignore", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const appDir = join(fixture.cwd, "packages", "app");
    const appNodeModules = join(appDir, "node_modules");
    const appSsh = join(appDir, ".ssh");
    await mkdir(appNodeModules, { recursive: true });
    await mkdir(appSsh, { recursive: true });
    await writeFile(join(appDir, "inside.txt"), "ok\n", "utf8");
    await writeFile(join(appNodeModules, "dep.js"), "1\n", "utf8");
    await writeFile(join(appSsh, "id_rsa"), "secret\n", "utf8");
    await chmod(appNodeModules, 0o000);
    await chmod(appSsh, 0o000);
    trackChmodRestore({ targetPath: appNodeModules, mode: 0o700 });
    trackChmodRestore({ targetPath: appSsh, mode: 0o700 });

    const subWorkspace = await createWorkspace({
      cwd: appDir,
      packageDir: fixture.packageDir,
    });
    const subListed = await enumerate(subWorkspace);
    expect(subListed.paths).toEqual(["inside.txt"]);
    expect(subListed.omissions["node_modules"]).toBe(1);
    expect(subListed.omissions["protected"]).toBe(1);

    const rootWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const rootListed = await enumerate(rootWorkspace);
    expect(rootListed.paths).toEqual(["README.md", "packages/app/inside.txt"]);
    expect(rootListed.omissions["node_modules"]).toBe(1);
    expect(rootListed.omissions["protected"]).toBe(1);

    const gitignorePath = join(appDir, ".gitignore");
    await writeFile(gitignorePath, "*.tmp\n", "utf8");
    await chmod(gitignorePath, 0o000);
    trackChmodRestore({ targetPath: gitignorePath, mode: 0o600 });
    await expect(enumerate(subWorkspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );

    const embeddedFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(embeddedFixture.cwd);
    const embeddedBirdHome = join(embeddedFixture.cwd, "local-magpie-home");
    const embeddedPackageDir = join(embeddedBirdHome, "launch", "package");
    const embeddedLocked = join(embeddedBirdHome, "locked-sub");
    await mkdir(embeddedPackageDir, { recursive: true });
    await mkdir(embeddedLocked, { recursive: true });
    await writeFile(join(embeddedFixture.cwd, "keep.txt"), "ok\n", "utf8");
    await writeFile(join(embeddedLocked, "inner.txt"), "secret\n", "utf8");
    await chmod(embeddedLocked, 0o000);
    trackChmodRestore({ targetPath: embeddedLocked, mode: 0o700 });

    const embeddedWorkspace = await createWorkspace({
      cwd: embeddedFixture.cwd,
      packageDir: embeddedPackageDir,
    });
    const embeddedListed = await enumerate(embeddedWorkspace);
    expect(embeddedListed.paths).toEqual(["README.md", "keep.txt"]);
    expect(embeddedListed.omissions["protected"]).toBeGreaterThanOrEqual(1);
  });

  it("fails closed when .git/info/exclude or .git/info is unreadable at repo root", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const gitInfoPath = join(fixture.cwd, ".git", "info");
    const excludePath = join(gitInfoPath, "exclude");
    await writeFile(excludePath, "secret-ignored.txt\n", "utf8");
    await writeFile(
      join(fixture.cwd, "secret-ignored.txt"),
      "must stay ignored\n",
      "utf8",
    );

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const beforeListed = await enumerate(workspace);
    expect(beforeListed.paths).toEqual(["README.md"]);
    expect(beforeListed.omissions).toEqual({});

    const checkpoint = await capture(workspace);
    const runsBefore = await readdir(join(fixture.birdHome, "guards"));

    const originalExcludeMode = (await lstat(excludePath)).mode & 0o777;
    await chmod(excludePath, 0o000);
    trackChmodRestore({ targetPath: excludePath, mode: originalExcludeMode });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    expect(await readdir(join(fixture.birdHome, "guards"))).toEqual(runsBefore);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await chmod(excludePath, originalExcludeMode);
    const originalInfoMode = (await lstat(gitInfoPath)).mode & 0o777;
    await chmod(gitInfoPath, 0o000);
    trackChmodRestore({ targetPath: gitInfoPath, mode: originalInfoMode });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await chmod(gitInfoPath, originalInfoMode);
  });

  it("rejects unreadable separate gitDir metadata end-to-end and rejects case-variant metadata warnings", async () => {
    const fixture = await createCheckpointTempFixture();
    const customGitDir = join(fixture.cwd, "custom-git-meta");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: [
        "init",
        "--initial-branch=main",
        `--separate-git-dir=${customGitDir}`,
      ],
    });
    await writeFile(join(fixture.cwd, "README.md"), "initial\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "README.md"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "separate git dir"],
    });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const customExcludePath = join(customGitDir, "info", "exclude");
    const originalMode = (await lstat(customExcludePath)).mode & 0o777;
    await chmod(customExcludePath, 0o000);
    trackChmodRestore({ targetPath: customExcludePath, mode: originalMode });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unsafe|unreadable|metadata|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(
      /unsafe|unreadable|metadata|warning|git/i,
    );
    await chmod(customExcludePath, originalMode);

    const caseInsensitiveWorkspace = { ...workspace, isCaseInsensitive: true };
    const customTracker = createOmissionTracker();
    await expect(
      validateGitListingStderr({
        workspace,
        stderrText:
          "warning: unable to access 'custom-git-meta/info/exclude': Permission denied\n",
        omissionTracker: customTracker,
      }),
    ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    await expect(
      validateGitListingStderr({
        workspace,
        stderrText:
          "warning: could not open directory 'custom-git-meta/': Permission denied\n",
        omissionTracker: customTracker,
      }),
    ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    await expect(
      validateGitListingStderr({
        workspace: caseInsensitiveWorkspace,
        stderrText:
          "warning: unable to access '.GIT/info/exclude': Permission denied\n",
        omissionTracker: customTracker,
      }),
    ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    expect(customTracker.toRecord()).toEqual({});
  });
});
