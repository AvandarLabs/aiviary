import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  createNamedFifo,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../guards/checkpoint/capture.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
} from "../../guards/checkpoint/checkpoint.types.ts";
import { makeSanitizedGitEnvironment } from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";
import { readCheckpointManifest } from "../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import { makeDeclarationDigestFromChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { createWorkspace } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  MAX_PLAN_PATH_LISTING_BYTES,
  assertPlanTargets,
  buildEligiblePathListing,
  createPlanningScope,
  scanPlanTree,
} from "../workspace.ts";

afterEach(cleanupCheckpointTestFixtures);

const _DATES_DIGEST = makeDeclarationDigestFromChecks([
  { id: "dates", command: "pnpm test dates" },
]);

const _EMPTY_DIGEST = makeDeclarationDigestFromChecks([]);

const _PLAN_RUN_ID = "0123456789abcdef0123456789abcdef";
const _OTHER_RUN_ID = "fedcba9876543210fedcba9876543210";

/** Writes the shared dates example file (`src/date.ts` line 1: `return null`). */
async function _writeDatesFixtureFile(cwd: string): Promise<string> {
  const srcDir = join(cwd, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Returns `true` when `targetPath` exists on disk without following links. */
async function _pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe("planning workspace tree parity and encoding", () => {
  it("matches M5 checkpoint.tree.scan in Git repos and changes digest on ID or declaration changes without writing checkpoints", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await _writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, "deleted.txt"), "gone\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts", "deleted.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add dates and deleted file"],
    });
    await unlink(join(fixture.cwd, "deleted.txt"));
    await writeFile(join(fixture.cwd, "untracked.txt"), "draft\n", "utf8");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "pkg", "index.js"),
      "export {}\n",
      "utf8",
    );

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    const manifestPaths = new Set(
      manifest.entries.map((entry) => {
        return entry.path;
      }),
    );

    const planHome = join(fixture.root, "plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: true,
    });
    const plan = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: manifestPaths,
    });

    expect(plan.digest).toBe(await checkpoint.tree.scan(_DATES_DIGEST));
    expect(plan.sourceMode).toBe("git");
    expect(plan.cwd).toBe(scope.cwd);
    expect(plan.cwdIdentity).toEqual({
      dev: scope.cwdIdentity.dev.toString(10),
      ino: scope.cwdIdentity.ino.toString(10),
    });
    expect(plan.cwdIdentity.dev).toMatch(/^\d+$/);
    expect(plan.cwdIdentity.ino).toMatch(/^\d+$/);
    expect(plan.git).toBeDefined();
    if (plan.git !== undefined && scope.git.status === "repo") {
      expect(plan.git.topLevel).toBe(scope.git.topLevel);
      expect(plan.git.gitDir).toBe(scope.git.gitDir);
      expect(plan.git.gitCommonDir).toBe(scope.git.gitCommonDir);
      expect(plan.git.identities).toEqual(
        scope.gitIdentities.map((identity) => {
          return {
            dev: identity.dev.toString(10),
            ino: identity.ino.toString(10),
          };
        }),
      );
    }
    expect(plan.initialPaths).toEqual([
      "README.md",
      "deleted.txt",
      "src/date.ts",
      "untracked.txt",
    ]);
    expect(plan.presentPaths).toEqual([
      "README.md",
      "src/date.ts",
      "untracked.txt",
    ]);
    expect(plan.omissions["protected"]).toBeGreaterThanOrEqual(1);
    expect(plan.omissions["node_modules"]).toBe(1);
    expect(() => {
      return JSON.stringify(plan);
    }).not.toThrow();

    const differentRunId = await scanPlanTree({
      scope,
      runId: _OTHER_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(differentRunId.digest).not.toBe(plan.digest);

    const differentDeclarations = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: _EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(differentDeclarations.digest).not.toBe(plan.digest);

    expect(await _pathExists(join(planHome, "guards"))).toBe(false);
  });

  it("matches M5 checkpoint.tree.scan in plain folders without creating checkpoints", async () => {
    const fixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, "B.txt"), "B\n", "utf8");
    await writeFile(join(fixture.cwd, "_a.txt"), "_\n", "utf8");
    await writeFile(join(fixture.cwd, ".env.local"), "SECRET=plain\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    const manifestPaths = new Set(
      manifest.entries.map((entry) => {
        return entry.path;
      }),
    );

    const planHome = join(fixture.root, "plain-plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: false,
    });
    expect(await _pathExists(planHome)).toBe(false);
    expect(scope.birdHomeIdentity).toBeUndefined();

    const plan = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: _EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(plan.digest).toBe(await checkpoint.tree.scan(_EMPTY_DIGEST));
    expect(plan.sourceMode).toBe("plain");
    expect(plan.git).toBeUndefined();
    expect(plan.omissions["protected"]).toBe(1);
    expect(await _pathExists(planHome)).toBe(false);

    const otherRun = await scanPlanTree({
      scope,
      runId: _OTHER_RUN_ID,
      declarationDigest: _EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(otherRun.digest).not.toBe(plan.digest);
  });
});

describe("createPlanningScope home isolation and validation", () => {
  it("rejects nested home, inverse overlap, symlink aliases, and case aliases before mkdir", async () => {
    const fixture = await createCheckpointTempFixture("Project");
    await _writeDatesFixtureFile(fixture.cwd);

    const nestedHome = join(fixture.cwd, "nested", "magpie-home");
    await expect(
      createPlanningScope({ cwd: fixture.cwd, home: nestedHome, create: true }),
    ).rejects.toThrow();
    expect(await _pathExists(join(fixture.cwd, "nested"))).toBe(false);

    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        home: fixture.cwd,
        create: true,
      }),
    ).rejects.toThrow();

    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        home: dirname(fixture.cwd),
        create: true,
      }),
    ).rejects.toThrow();

    const cwdLink = join(fixture.root, "cwd-symlink");
    await symlink(fixture.cwd, cwdLink);
    const homeViaCwdLink = join(cwdLink, "via-link-home");
    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        home: homeViaCwdLink,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(join(fixture.cwd, "via-link-home"))).toBe(false);

    const homeViaCanonicalOfSymlinkCwd = join(fixture.cwd, "canonical-sub");
    await expect(
      createPlanningScope({
        cwd: cwdLink,
        home: homeViaCanonicalOfSymlinkCwd,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(homeViaCanonicalOfSymlinkCwd)).toBe(false);

    const otherDir = join(fixture.root, "other-dir");
    await mkdir(otherDir, { mode: 0o700 });
    const otherLink = join(fixture.root, "other-link");
    await symlink(otherDir, otherLink);
    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        home: join(otherLink, "magpie-home"),
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(join(otherDir, "magpie-home"))).toBe(false);

    const validScope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "clean-home"),
      create: false,
    });
    if (validScope.isCaseInsensitive) {
      const lowerAliasHome = join(fixture.root, "project", "case-home");
      await expect(
        createPlanningScope({
          cwd: fixture.cwd,
          home: lowerAliasHome,
          create: true,
        }),
      ).rejects.toThrow();
      expect(await _pathExists(join(fixture.cwd, "case-home"))).toBe(false);
    }
  });

  it("rejects repository roots, linked-worktree admin roots, and unsafe ancestors before mkdir", async () => {
    const fixture = await createCheckpointTempFixture();
    const mainRepo = join(fixture.root, "main-repo");
    const worktreeDir = join(fixture.root, "wt-branch");
    const subDir = join(worktreeDir, "packages", "dates");
    await initCheckpointGitRepo(mainRepo);
    await runCheckpointGit({
      repositoryDirectory: mainRepo,
      args: ["worktree", "add", "-b", "feature", worktreeDir],
    });
    await mkdir(subDir, { recursive: true });

    const siblingInRepo = join(worktreeDir, "packages", "other", "home");
    await expect(
      createPlanningScope({
        cwd: subDir,
        home: siblingInRepo,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(join(worktreeDir, "packages", "other"))).toBe(
      false,
    );

    const wtAdminHome = join(
      mainRepo,
      ".git",
      "worktrees",
      "wt-branch",
      "magpie-home",
    );
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: wtAdminHome,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(wtAdminHome)).toBe(false);

    const commonAdminHome = join(mainRepo, ".git", "magpie-home");
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: commonAdminHome,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(commonAdminHome)).toBe(false);

    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: mainRepo,
        create: true,
      }),
    ).rejects.toThrow();

    const fileAncestor = join(fixture.root, "regular-file");
    await writeFile(fileAncestor, "not a dir\n", "utf8");
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: join(fileAncestor, "home"),
        create: true,
      }),
    ).rejects.toThrow();

    const worldWritableAncestor = join(fixture.root, "world-writable");
    await mkdir(worldWritableAncestor, { mode: 0o777 });
    await chmod(worldWritableAncestor, 0o777);
    trackChmodRestore({ targetPath: worldWritableAncestor, mode: 0o700 });
    const homeUnderWorldWritable = join(worldWritableAncestor, "magpie-home");
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: homeUnderWorldWritable,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(homeUnderWorldWritable)).toBe(false);

    await expect(
      createPlanningScope({ cwd: worktreeDir, home: "", create: true }),
    ).rejects.toThrow();
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: "relative-home",
        create: true,
      }),
    ).rejects.toThrow();
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: `${fixture.root}/a/../escape`,
        create: true,
      }),
    ).rejects.toThrow();
    await expect(
      createPlanningScope({ cwd: worktreeDir, home: "/", create: true }),
    ).rejects.toThrow();
  });

  it("uses core resolveBirdHome, creates 0700 private directories only on create:true, and never creates on lookup", async () => {
    const fixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(fixture.cwd);

    const lookupHome = join(fixture.root, "lookup-only", "magpie-home");
    const lookupScope = await createPlanningScope({
      cwd: fixture.cwd,
      env: { MAGPIE_HOME: lookupHome },
      create: false,
    });
    expect(lookupScope.birdHome).toBe(lookupHome);
    expect(lookupScope.birdHomeIdentity).toBeUndefined();
    expect(await _pathExists(join(fixture.root, "lookup-only"))).toBe(false);

    const nestedEnvHome = join(fixture.cwd, "bad-env-home");
    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        env: { MAGPIE_HOME: nestedEnvHome },
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(nestedEnvHome)).toBe(false);

    const createdHome = join(fixture.root, "fresh-parent", "magpie-home");
    const createdScope = await createPlanningScope({
      cwd: fixture.cwd,
      env: { MAGPIE_HOME: createdHome },
      create: true,
    });
    expect(createdScope.birdHome).toBe(createdHome);
    expect(createdScope.birdHomeIdentity).toBeDefined();

    const parentStats = await lstat(join(fixture.root, "fresh-parent"), {
      bigint: true,
    });
    const homeStats = await lstat(createdHome, { bigint: true });
    expect(Number(parentStats.mode & 0o777n)).toBe(0o700);
    expect(Number(homeStats.mode & 0o777n)).toBe(0o700);
    expect(createdScope.birdHomeIdentity).toEqual({
      dev: homeStats.dev,
      ino: homeStats.ino,
    });

    const userHomeDir = join(fixture.root, "user-home");
    await mkdir(userHomeDir, { mode: 0o700 });
    const defaultHomeScope = await createPlanningScope({
      cwd: fixture.cwd,
      env: {},
      userHome: userHomeDir,
      create: true,
    });
    expect(defaultHomeScope.birdHome).toBe(join(userHomeDir, ".magpie"));
    expect(defaultHomeScope.birdHomeIdentity).toBeDefined();

    const symlinkHomeTarget = join(fixture.root, "symlink-home-target");
    const symlinkHome = join(fixture.root, "symlink-home");
    await mkdir(symlinkHomeTarget, { mode: 0o700 });
    await symlink(symlinkHomeTarget, symlinkHome);
    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        home: symlinkHome,
        create: false,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it("allows non-existent homes directly under verified macOS system links (/tmp, /var) on lookup and creation", async () => {
    if (process.platform !== "darwin") {
      return;
    }
    const fixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(fixture.cwd);
    const uniqueName = `magpie-darwin-scope-test-${randomUUID()}`;
    const tmpHomeAlias = `/tmp/${uniqueName}`;
    const canonicalTmpHome = `/private/tmp/${uniqueName}`;
    const varHomeAlias = `/var/${uniqueName}`;
    const canonicalVarHome = `/private/var/${uniqueName}`;

    try {
      const lookupTmpScope = await createPlanningScope({
        cwd: fixture.cwd,
        home: tmpHomeAlias,
        create: false,
      });
      expect(lookupTmpScope.birdHome).toBe(canonicalTmpHome);
      expect(lookupTmpScope.birdHomeIdentity).toBeUndefined();
      expect(await _pathExists(canonicalTmpHome)).toBe(false);

      const lookupVarScope = await createPlanningScope({
        cwd: fixture.cwd,
        home: varHomeAlias,
        create: false,
      });
      expect(lookupVarScope.birdHome).toBe(canonicalVarHome);
      expect(lookupVarScope.birdHomeIdentity).toBeUndefined();
      expect(await _pathExists(canonicalVarHome)).toBe(false);

      const createdTmpScope = await createPlanningScope({
        cwd: fixture.cwd,
        home: tmpHomeAlias,
        create: true,
      });
      expect(createdTmpScope.birdHome).toBe(canonicalTmpHome);
      const createdStats = await lstat(canonicalTmpHome, { bigint: true });
      expect(Number(createdStats.mode & 0o777n)).toBe(0o700);
      expect(createdTmpScope.birdHomeIdentity).toEqual({
        dev: createdStats.dev,
        ino: createdStats.ino,
      });
    } finally {
      await rm(canonicalTmpHome, { recursive: true, force: true });
    }
  });
});

describe("Git read-only safeguards: fsmonitor sentinel, failed probe, and unchanged index", () => {
  it("disables repo-local core.fsmonitor, sets GIT_NO_LAZY_FETCH=1, and leaves index, HEAD, and refs untouched", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await _writeDatesFixtureFile(fixture.cwd);

    const sentinelFile = join(fixture.root, "fsmonitor-ran.txt");
    const hookScript = join(fixture.root, "fsmonitor-sentinel.sh");
    await writeFile(
      hookScript,
      `#!/bin/sh\nprintf 'ran\\n' > "${sentinelFile}"\nprintf '/\\0'\n`,
      "utf8",
    );
    await chmod(hookScript, 0o755);

    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["config", "core.fsmonitor", hookScript],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["config", "core.fsmonitorHookVersion", "1"],
    });

    // Positive control: plain Git without `-c core.fsmonitor=false` fires the hook.
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["status", "--short"],
    });
    expect(await _pathExists(sentinelFile)).toBe(true);
    await unlink(sentinelFile);
    expect(await _pathExists(sentinelFile)).toBe(false);

    const indexPath = join(fixture.cwd, ".git", "index");
    const headPath = join(fixture.cwd, ".git", "HEAD");
    const indexBefore = await readFile(indexPath);
    const headBefore = await readFile(headPath);
    const refsBefore = await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["show-ref"],
    });

    expect(makeSanitizedGitEnvironment()["GIT_NO_LAZY_FETCH"]).toBe("1");

    const planHome = join(fixture.root, "fsmonitor-plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: true,
    });
    const binding = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
    });
    await assertPlanTargets({ scope, files: ["src/date.ts", "src/new.ts"] });

    expect(binding.sourceMode).toBe("git");
    expect(await _pathExists(sentinelFile)).toBe(false);
    expect(await readFile(indexPath)).toEqual(indexBefore);
    expect(await readFile(headPath)).toEqual(headBefore);
    expect(
      await runCheckpointGit({
        repositoryDirectory: fixture.cwd,
        args: ["show-ref"],
      }),
    ).toBe(refsBefore);
  });

  it("rejects failed Git probes and Git admin cwds before mkdir", async () => {
    const malformedFixture = await createCheckpointTempFixture();
    await writeFile(
      join(malformedFixture.cwd, ".git"),
      "gitdir: /nonexistent/broken-gitdir\n",
      "utf8",
    );
    const malformedHome = join(malformedFixture.root, "should-not-exist");
    await expect(
      createPlanningScope({
        cwd: malformedFixture.cwd,
        home: malformedHome,
        create: true,
      }),
    ).rejects.toThrow(/git/i);
    expect(await _pathExists(malformedHome)).toBe(false);

    const noGitFixture = await createCheckpointTempFixture();
    const noGitHome = join(noGitFixture.root, "no-git-home");
    await expect(
      createPlanningScope({
        cwd: noGitFixture.cwd,
        home: noGitHome,
        create: true,
        gitEnv: { PATH: "" },
      }),
    ).rejects.toThrow(/git/i);
    expect(await _pathExists(noGitHome)).toBe(false);

    const gitDirFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(gitDirFixture.cwd);
    const adminCwdHome = join(gitDirFixture.root, "admin-cwd-home");
    await expect(
      createPlanningScope({
        cwd: join(gitDirFixture.cwd, ".git"),
        home: adminCwdHome,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await _pathExists(adminCwdHome)).toBe(false);
  });
});

describe("planning tree drift, retention, scope checks, bounds, and 16 KiB listing", () => {
  it("detects same-size edit, chmod, deletion, and ignored-after-pin drift across retained paths", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const datePath = await _writeDatesFixtureFile(fixture.cwd);
    const notesPath = join(fixture.cwd, "notes.txt");
    await writeFile(notesPath, "visible-1\n", "utf8");
    await chmod(datePath, 0o644);
    await chmod(notesPath, 0o644);

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "drift-home"),
      create: true,
    });
    const pinned = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
    });

    // Same-size edit preserving mtime/atime must still change the digest.
    const originalDateStats = await lstat(datePath);
    await writeFile(datePath, "return zero\n", "utf8");
    await utimes(datePath, originalDateStats.atime, originalDateStats.mtime);
    const afterSameSize = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterSameSize.digest).not.toBe(pinned.digest);

    await writeFile(datePath, "return null\n", "utf8");
    const restored = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(restored.digest).toBe(pinned.digest);

    // Mode-only chmod drift.
    await chmod(datePath, 0o755);
    const afterChmod = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterChmod.digest).not.toBe(pinned.digest);
    await chmod(datePath, 0o644);

    // Ignored-after-pin drift via .git/info/exclude (no working-tree .gitignore edit).
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "notes.txt\n",
      "utf8",
    );
    const afterExcludeUnchanged = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterExcludeUnchanged.digest).toBe(pinned.digest);

    await writeFile(notesPath, "visible-2\n", "utf8");
    const afterIgnoredEdit = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterIgnoredEdit.digest).not.toBe(pinned.digest);

    await unlink(notesPath);
    const afterIgnoredDelete = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterIgnoredDelete.digest).not.toBe(afterIgnoredEdit.digest);
    expect(afterIgnoredDelete.digest).not.toBe(pinned.digest);
  });

  it("rejects scope swaps, incomparable retained paths, and byte/file limit overflows", async () => {
    const swapFixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(swapFixture.cwd);
    const plainScope = await createPlanningScope({
      cwd: swapFixture.cwd,
      home: join(swapFixture.root, "swap-home"),
      create: true,
    });
    await initCheckpointGitRepo(swapFixture.cwd);
    await expect(
      scanPlanTree({
        scope: plainScope,
        runId: _PLAN_RUN_ID,
        declarationDigest: _EMPTY_DIGEST,
      }),
    ).rejects.toThrow(/scope|git/i);

    const cwdSwapFixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(cwdSwapFixture.cwd);
    const cwdScope = await createPlanningScope({
      cwd: cwdSwapFixture.cwd,
      home: join(cwdSwapFixture.root, "cwd-swap-home"),
      create: true,
    });
    await rename(cwdSwapFixture.cwd, `${cwdSwapFixture.cwd}-old`);
    await mkdir(cwdSwapFixture.cwd, { recursive: true });
    await _writeDatesFixtureFile(cwdSwapFixture.cwd);
    await expect(
      scanPlanTree({
        scope: cwdScope,
        runId: _PLAN_RUN_ID,
        declarationDigest: _EMPTY_DIGEST,
      }),
    ).rejects.toThrow();

    const hardlinkFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(hardlinkFixture.cwd);
    const datePath = await _writeDatesFixtureFile(hardlinkFixture.cwd);
    const hardlinkScope = await createPlanningScope({
      cwd: hardlinkFixture.cwd,
      home: join(hardlinkFixture.root, "hardlink-home"),
      create: true,
    });
    const pinned = await scanPlanTree({
      scope: hardlinkScope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _EMPTY_DIGEST,
    });
    await link(datePath, join(hardlinkFixture.root, "external-alias.ts"));
    await expect(
      scanPlanTree({
        scope: hardlinkScope,
        runId: _PLAN_RUN_ID,
        declarationDigest: _EMPTY_DIGEST,
        retainedPaths: pinned.initialPaths,
      }),
    ).rejects.toThrow(/incomparable|excluded/i);

    const overflowBytesFixture = await createCheckpointTempFixture();
    const bigFile = join(overflowBytesFixture.cwd, "big.bin");
    await writeFile(bigFile, "");
    await truncate(bigFile, MAX_CHECKPOINT_BYTES + 1);
    const overflowScope = await createPlanningScope({
      cwd: overflowBytesFixture.cwd,
      home: join(overflowBytesFixture.root, "bytes-home"),
      create: true,
    });
    await expect(
      scanPlanTree({
        scope: overflowScope,
        runId: _PLAN_RUN_ID,
        declarationDigest: _EMPTY_DIGEST,
      }),
    ).rejects.toThrow(/byte|limit/i);

    const tooManyRetained = Array.from(
      { length: MAX_CHECKPOINT_FILES + 1 },
      (_unused, index) => {
        return `file-${index}.txt`;
      },
    );
    const countFixture = await createCheckpointTempFixture();
    const countScope = await createPlanningScope({
      cwd: countFixture.cwd,
      home: join(countFixture.root, "count-home"),
      create: true,
    });
    await expect(
      scanPlanTree({
        scope: countScope,
        runId: _PLAN_RUN_ID,
        declarationDigest: _EMPTY_DIGEST,
        retainedPaths: tooManyRetained,
      }),
    ).rejects.toThrow(/limit|retained|overflow/i);
  });

  it("lists sorted whole eligible names within 16 KiB UTF-8 with an exact omission count", () => {
    expect(MAX_PLAN_PATH_LISTING_BYTES).toBe(16_384);

    const small = buildEligiblePathListing(["a.ts", "B.ts", "_a.ts"]);
    expect(small).toEqual({
      paths: ["B.ts", "_a.ts", "a.ts"],
      omittedCount: 0,
      excludedCount: 0,
      totalCount: 3,
      byteLength: Buffer.byteLength("B.ts\n_a.ts\na.ts", "utf8"),
    });

    // Multibyte names (> 16 KiB total) stay whole and strictly <= 16,384 UTF-8 bytes.
    const multibyteNames = Array.from({ length: 450 }, (_unused, index) => {
      const padded = String(index).padStart(3, "0");
      return `src/日付-モジュール-${padded}/検証ファイル-${padded}.ts`;
    });
    const bounded = buildEligiblePathListing(multibyteNames);
    expect(bounded.totalCount).toBe(multibyteNames.length);
    expect(bounded.omittedCount).toBe(
      multibyteNames.length - bounded.paths.length,
    );
    expect(bounded.omittedCount).toBeGreaterThan(0);
    expect(bounded.paths.length).toBeGreaterThan(0);
    expect(bounded.byteLength).toBe(
      Buffer.byteLength(bounded.paths.join("\n"), "utf8"),
    );
    expect(bounded.byteLength).toBeLessThanOrEqual(MAX_PLAN_PATH_LISTING_BYTES);

    // Exact prefix of sorted names and adding the next name would exceed 16 KiB.
    const sortedAll = [...multibyteNames].sort();
    expect(bounded.paths).toEqual(sortedAll.slice(0, bounded.paths.length));
    const withNext = sortedAll.slice(0, bounded.paths.length + 1).join("\n");
    expect(Buffer.byteLength(withNext, "utf8")).toBeGreaterThan(
      MAX_PLAN_PATH_LISTING_BYTES,
    );

    // Exact boundary: 16,384 bytes fits; adding 1 more path (with newline) omits it.
    const exactParts = [
      ...Array.from({ length: 8 }, (_unused, index) => {
        return `a${index}/${"x".repeat(1997)}`;
      }),
      `a8/${"x".repeat(373)}`,
    ];
    expect(Buffer.byteLength(exactParts.join("\n"), "utf8")).toBe(
      MAX_PLAN_PATH_LISTING_BYTES,
    );
    const exactResult = buildEligiblePathListing([...exactParts, "z.ts"]);
    expect(exactResult).toEqual({
      paths: exactParts,
      omittedCount: 1,
      excludedCount: 0,
      totalCount: 10,
      byteLength: MAX_PLAN_PATH_LISTING_BYTES,
    });
  });

  it("filters out lexically unreadable planning paths before budgeting 16 KiB while retaining them in scanPlanTree", async () => {
    // Names rejected by `isSafePlanningRelativePath` are excluded before budgeting
    // and never consume the model-visible byte allowance.
    const hugeAtName = `@${"x".repeat(100)}.ts`;
    const filtered = buildEligiblePathListing(
      [
        "@types.ts",
        hugeAtName,
        "~/home.ts",
        "file:doc.ts",
        "bad\u00A0space.ts",
        "sub\\back.ts",
        ".env",
        "node_modules/pkg/index.js",
        "a".repeat(2049),
        "a.ts",
        "z.ts",
      ],
      16,
    );
    expect(filtered).toEqual({
      paths: ["a.ts", "z.ts"],
      omittedCount: 0,
      excludedCount: 9,
      totalCount: 2,
      byteLength: Buffer.byteLength("a.ts\nz.ts", "utf8"),
    });

    // Real Git repo with `@types.ts`: retained in `initialPaths`/`presentPaths`
    // and digest-bound for drift detection, but excluded from `pathListing.paths`.
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await _writeDatesFixtureFile(fixture.cwd);
    const atTypesPath = join(fixture.cwd, "@types.ts");
    await writeFile(atTypesPath, "export type X = number;\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts", "@types.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add @types.ts"],
    });

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "at-types-home"),
      create: true,
    });
    const firstScan = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _EMPTY_DIGEST,
    });
    expect(firstScan.initialPaths).toContain("@types.ts");
    expect(firstScan.presentPaths).toContain("@types.ts");
    expect(firstScan.pathListing.paths).toEqual(["README.md", "src/date.ts"]);
    expect(firstScan.pathListing.excludedCount).toBe(1);
    expect(firstScan.pathListing.totalCount).toBe(2);
    expect(firstScan.pathListing.omittedCount).toBe(0);

    // Editing `@types.ts` still changes the retained tree digest.
    await writeFile(atTypesPath, "export type X = string;\n", "utf8");
    const editedScan = await scanPlanTree({
      scope,
      runId: _PLAN_RUN_ID,
      declarationDigest: _EMPTY_DIGEST,
      retainedPaths: firstScan.initialPaths,
    });
    expect(editedScan.digest).not.toBe(firstScan.digest);
  });
});

describe("assertPlanTargets live target validation", () => {
  it("accepts existing eligible files and new paths under safe real ancestors", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await _writeDatesFixtureFile(fixture.cwd);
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
    await _writeDatesFixtureFile(fixture.cwd);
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

  it("validates existing and new targets in plain folders without Git", async () => {
    const fixture = await createCheckpointTempFixture();
    await _writeDatesFixtureFile(fixture.cwd);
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
