import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanningScope } from "../workspaceHelpers.ts";
import { pathExists, writeDatesFixtureFile } from "./workspaceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("createPlanningScope home isolation and validation", () => {
  it("rejects nested home, inverse overlap, symlink aliases, and case aliases before mkdir", async () => {
    const fixture = await createCheckpointTempFixture("Project");
    await writeDatesFixtureFile(fixture.cwd);

    const nestedHome = join(fixture.cwd, "nested", "magpie-home");
    await expect(
      createPlanningScope({ cwd: fixture.cwd, home: nestedHome, create: true }),
    ).rejects.toThrow();
    expect(await pathExists(join(fixture.cwd, "nested"))).toBe(false);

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
    expect(await pathExists(join(fixture.cwd, "via-link-home"))).toBe(false);

    const homeViaCanonicalOfSymlinkCwd = join(fixture.cwd, "canonical-sub");
    await expect(
      createPlanningScope({
        cwd: cwdLink,
        home: homeViaCanonicalOfSymlinkCwd,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await pathExists(homeViaCanonicalOfSymlinkCwd)).toBe(false);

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
    expect(await pathExists(join(otherDir, "magpie-home"))).toBe(false);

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
      expect(await pathExists(join(fixture.cwd, "case-home"))).toBe(false);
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
    expect(await pathExists(join(worktreeDir, "packages", "other"))).toBe(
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
    expect(await pathExists(wtAdminHome)).toBe(false);

    const commonAdminHome = join(mainRepo, ".git", "magpie-home");
    await expect(
      createPlanningScope({
        cwd: worktreeDir,
        home: commonAdminHome,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await pathExists(commonAdminHome)).toBe(false);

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
    expect(await pathExists(homeUnderWorldWritable)).toBe(false);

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
    await writeDatesFixtureFile(fixture.cwd);

    const lookupHome = join(fixture.root, "lookup-only", "magpie-home");
    const lookupScope = await createPlanningScope({
      cwd: fixture.cwd,
      env: { MAGPIE_HOME: lookupHome },
      create: false,
    });
    expect(lookupScope.birdHome).toBe(lookupHome);
    expect(lookupScope.birdHomeIdentity).toBeUndefined();
    expect(await pathExists(join(fixture.root, "lookup-only"))).toBe(false);

    const nestedEnvHome = join(fixture.cwd, "bad-env-home");
    await expect(
      createPlanningScope({
        cwd: fixture.cwd,
        env: { MAGPIE_HOME: nestedEnvHome },
        create: true,
      }),
    ).rejects.toThrow();
    expect(await pathExists(nestedEnvHome)).toBe(false);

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
    await writeDatesFixtureFile(fixture.cwd);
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
      expect(await pathExists(canonicalTmpHome)).toBe(false);

      const lookupVarScope = await createPlanningScope({
        cwd: fixture.cwd,
        home: varHomeAlias,
        create: false,
      });
      expect(lookupVarScope.birdHome).toBe(canonicalVarHome);
      expect(lookupVarScope.birdHomeIdentity).toBeUndefined();
      expect(await pathExists(canonicalVarHome)).toBe(false);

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
