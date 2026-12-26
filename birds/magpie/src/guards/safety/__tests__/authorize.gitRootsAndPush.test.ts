import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { parseShellActions } from "../parseShellActions/parseShellActions.ts";
import {
  discoverGitRoots,
  discoverGitWorktreeRoot,
} from "../pathsGitHelpers/pathsGitHelpers.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  authorizeResetInDir,
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  initTestGitRepo,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  runTestGit,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize Git worktree root display and push --repo prompts", () => {
  it("displays effective worktree root for nested git reset --hard and denies outside worktrees", async () => {
    const fixture = await suite.makeFixture();
    const repoDir = join(fixture.root, "nested-reset-repo");
    const subCwd = join(repoDir, "packages", "app");
    await initTestGitRepo(repoDir);
    await mkdir(subCwd, { recursive: true });

    const nestedWorkspace = await createWorkspace({
      cwd: subCwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: subCwd,
      confirm: async () => {
        return true;
      },
    });

    const decision = await authorize({
      workspace: nestedWorkspace,
      event: makeBashEventFromCommand("git reset --hard"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(decision.block).toBe(false);
    expect(confirm).toHaveBeenCalledWith(
      "Magpie confirm: git reset --hard",
      `Allow git reset --hard on:\n${repoDir}`,
      expect.any(Object),
    );

    const plainWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const plainCtx = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace: plainWorkspace,
          event: makeBashEventFromCommand("git reset --hard"),
          ctx: plainCtx.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(plainCtx.confirm).not.toHaveBeenCalled();
  });

  it("preserves trailing spaces and refuses embedded newlines in git reset --hard worktree roots", async () => {
    const fixture = await suite.makeFixture();
    const siblingDir = join(fixture.root, "spaced-repo");
    const spacedRepoDir = join(fixture.root, "spaced-repo ");
    const onlySpacedBase = join(fixture.root, "only-spaced");
    const onlySpacedRepo = `${onlySpacedBase} `;
    const nestedSub = join(spacedRepoDir, "packages", "app");
    const newlineRepo = join(fixture.root, "nl\nrepo");
    await Promise.all([
      mkdir(siblingDir, { recursive: true }),
      initTestGitRepo(spacedRepoDir),
      initTestGitRepo(onlySpacedRepo),
      initTestGitRepo(newlineRepo),
    ]);
    await mkdir(nestedSub, { recursive: true });

    expect(await discoverGitWorktreeRoot(nestedSub)).toEqual({
      status: "worktree",
      topLevel: spacedRepoDir,
      gitDir: join(spacedRepoDir, ".git"),
    });
    const spaced = await authorizeResetInDir({
      cwd: nestedSub,
      packageDir: fixture.packageDir,
    });
    expect(spaced.decision.block).toBe(false);
    expect(spaced.confirm).toHaveBeenCalledWith(
      "Magpie confirm: git reset --hard",
      `Allow git reset --hard on:\n${siblingDir}\\x20`,
      expect.any(Object),
    );
    const onlySpaced = await authorizeResetInDir({
      cwd: onlySpacedRepo,
      packageDir: fixture.packageDir,
    });
    expect(onlySpaced.decision.block).toBe(false);
    expect(onlySpaced.confirm).toHaveBeenCalledWith(
      "Magpie confirm: git reset --hard",
      `Allow git reset --hard on:\n${onlySpacedBase}\\x20`,
      expect.any(Object),
    );

    expect(await discoverGitWorktreeRoot(newlineRepo)).toMatchObject({
      status: "indeterminate",
    });
    const newline = await authorizeResetInDir({
      cwd: newlineRepo,
      packageDir: fixture.packageDir,
    });
    expect(newline.decision.block).toBe(true);
    expect(newline.confirm).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "preserves trailing carriage returns in worktree roots and git rev-parse output lines",
    async () => {
      const fixture = await suite.makeFixture();
      const siblingDir = join(fixture.root, "cr-repo");
      const crRepoDir = `${siblingDir}\r`;
      const onlyCrBase = join(fixture.root, "only-cr");
      const onlyCrRepo = `${onlyCrBase}\r`;
      const nestedSub = join(crRepoDir, "packages", "app");
      const bareSibling = join(fixture.root, "bare-cr.git");
      const bareCrDir = `${bareSibling}\r`;
      const onlyBareCrDir = `${join(fixture.root, "only-bare-cr.git")}\r`;
      await Promise.all([
        mkdir(siblingDir, { recursive: true }),
        initTestGitRepo(crRepoDir),
        initTestGitRepo(onlyCrRepo),
        mkdir(bareSibling, { recursive: true }),
        mkdir(bareCrDir, { recursive: true }),
        mkdir(onlyBareCrDir, { recursive: true }),
      ]);
      await Promise.all([
        mkdir(nestedSub, { recursive: true }),
        runTestGit(bareCrDir, ["init", "--bare"]),
        runTestGit(onlyBareCrDir, ["init", "--bare"]),
      ]);

      expect(await discoverGitWorktreeRoot(nestedSub)).toEqual({
        status: "worktree",
        topLevel: crRepoDir,
        gitDir: join(crRepoDir, ".git"),
      });
      const withSibling = await authorizeResetInDir({
        cwd: nestedSub,
        packageDir: fixture.packageDir,
      });
      expect(withSibling.decision.block).toBe(false);
      expect(withSibling.confirm).toHaveBeenCalledWith(
        "Magpie confirm: git reset --hard",
        `Allow git reset --hard on:\n${siblingDir}\\r`,
        expect.any(Object),
      );
      const withoutSibling = await authorizeResetInDir({
        cwd: onlyCrRepo,
        packageDir: fixture.packageDir,
      });
      expect(withoutSibling.decision.block).toBe(false);
      expect(withoutSibling.confirm).toHaveBeenCalledWith(
        "Magpie confirm: git reset --hard",
        `Allow git reset --hard on:\n${onlyCrBase}\\r`,
        expect.any(Object),
      );
      expect(await discoverGitRoots(join(bareCrDir, "refs"))).toEqual({
        status: "repo",
        topLevel: bareCrDir,
        gitDir: bareCrDir,
        gitCommonDir: bareCrDir,
      });
      expect(await discoverGitRoots(join(onlyBareCrDir, "refs"))).toEqual({
        status: "repo",
        topLevel: onlyBareCrDir,
        gitDir: onlyBareCrDir,
        gitCommonDir: onlyBareCrDir,
      });
    },
  );

  it("carries explicit --repo remote and refspec into confirmation prompts and denies ambiguous forms", async () => {
    expect(
      parseShellActions({ command: "git push --repo=upstream +main" }),
    ).toEqual([]);
    expect(
      parseShellActions({ command: "git push --force --repo=upstream +main" }),
    ).toEqual([
      expect.objectContaining({
        kind: "git-force-push",
        label: "git force push",
        target: "+main",
      }),
    ]);
    expect(
      parseShellActions({ command: "git push --repo=upstream origin +main" }),
    ).toEqual([
      expect.objectContaining({
        kind: "git-force-push",
        label: "git force push",
        target: "origin +main",
      }),
    ]);

    const fixture = await suite.makeFixture();
    const repoDir = join(fixture.root, "push-repo");
    const subCwd = join(repoDir, "packages", "app");
    await initTestGitRepo(repoDir);
    await mkdir(subCwd, { recursive: true });
    const workspace = await createWorkspace({
      cwd: subCwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: subCwd,
      confirm: async () => {
        return true;
      },
    });
    const cases: Array<[string, string, string]> = [
      ["git push --force --repo=upstream", "git force push", "upstream"],
      ["git push --force --repo upstream", "git force push", "upstream"],
      ["git push --force --repo=upstream +main", "git force push", "+main"],
      [
        "git push --repo=upstream origin +main",
        "git force push",
        "origin +main",
      ],
      ["git push --mirror --repo=upstream", "git push --mirror", "upstream"],
    ];
    for (const [command, actionLabel, target] of cases) {
      confirm.mockClear();
      const decision = await authorize({
        workspace,
        event: makeBashEventFromCommand(command),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected confirm allow for ${command}`).toBe(
        false,
      );
      expect(confirm).toHaveBeenCalledWith(
        `Magpie confirm: ${actionLabel}`,
        `Allow ${actionLabel} on:\n${target} (${repoDir})`,
        expect.any(Object),
      );
    }

    confirm.mockClear();
    for (const command of [
      "git push --force --repo",
      "git push --force --repo=",
      'git push --force --repo "$REMOTE"',
      'git push --force --repo="$REMOTE"',
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event: makeBashEventFromCommand(command),
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });
});
