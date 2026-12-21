import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  initTestGitRepo,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  makeWriteEventFromPath,
  runTestGit,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize transfer targets, destructive ancestors, and symlink hops", () => {
  it("refuses destructive ancestors including linked worktree main repo and protected descendants", async () => {
    const fixture = await suite.makeFixture();
    const mainRepo = join(fixture.root, "main-repo");
    const worktreeDir = join(fixture.root, "wt-branch");
    await initTestGitRepo(mainRepo);
    await runTestGit(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat-wt",
      worktreeDir,
    ]);
    await mkdir(join(worktreeDir, "app", "nested"), { recursive: true });
    await writeFile(join(worktreeDir, "app", "nested", ".env.local"), "K=1\n");

    const workspace = await createWorkspace({
      cwd: worktreeDir,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: worktreeDir,
      confirm: async () => {
        return true;
      },
    });

    const refusedCommands = [
      "rm -rf /",
      "rm -rf .",
      "rm -rf ..",
      `rm -rf '${mainRepo}'`,
      `rm -rf '${fixture.birdHome}'`,
      "rm -rf app",
      "mv app app-moved",
    ];
    for (const command of refusedCommands) {
      const decision = await authorize({
        workspace,
        event: makeBashEventFromCommand(command),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("classifies cp implicit children and both source and destination sides of mv", async () => {
    const fixture = await suite.makeFixture();
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await mkdir(join(fixture.cwd, "dest"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", "ok.txt"), "ok\n", "utf8");
    await writeFile(join(fixture.cwd, "sub", ".env"), "S=1\n", "utf8");
    await writeFile(join(fixture.outsideDir, "tmpl.txt"), "t\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("cp sub/ok.txt ."),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);

    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand(
            `cp '${join(fixture.outsideDir, "tmpl.txt")}' local.txt`,
          ),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(confirm).not.toHaveBeenCalled();

    for (const refused of [
      "cp sub/.env dest",
      "cp sub/.env .",
      "mv sub/ok.txt dest/.env",
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event: makeBashEventFromCommand(refused),
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
        `expected refuse for ${refused}`,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();

    const confirmMoveFromOutside = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `mv '${join(fixture.outsideDir, "tmpl.txt")}' local.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(confirmMoveFromOutside.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    const confirmMoveToOutside = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `mv sub/ok.txt '${join(fixture.outsideDir, "moved.txt")}'`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(confirmMoveToOutside.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("blocks intermediate protected symlink hops, symlink loops, dangling dirs, and percent-encoded file URLs", async () => {
    const fixture = await suite.makeFixture();
    await mkdir(join(fixture.cwd, ".ssh"), { recursive: true });
    const safeFile = join(fixture.cwd, "safe.txt");
    await writeFile(safeFile, "ok\n", "utf8");
    const hop2 = join(fixture.cwd, ".ssh", "hop2");
    const hop1 = join(fixture.cwd, "hop1");
    await symlink(safeFile, hop2);
    await symlink(hop2, hop1);

    const loopA = join(fixture.cwd, "loop-a");
    const loopB = join(fixture.cwd, "loop-b");
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);

    const danglingDir = join(fixture.cwd, "dangling-dir");
    await symlink(join(fixture.cwd, "nonexistent-parent"), danglingDir);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    for (const target of [
      hop1,
      loopA,
      join(danglingDir, "child.txt"),
      "file:///%2eenv",
    ]) {
      const decision = await authorize({
        workspace,
        event: makeWriteEventFromPath(target),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected refuse for ${target}`).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms outside-to-inside symlinks and shell .. traversal after symlinks", async () => {
    const fixture = await suite.makeFixture();
    const insideFile = join(fixture.cwd, "inside.txt");
    await writeFile(insideFile, "hi\n", "utf8");
    const outsideLinkIn = join(fixture.outsideDir, "link-in.txt");
    await symlink(insideFile, outsideLinkIn);

    const outsideSub = join(fixture.outsideDir, "sub");
    await mkdir(outsideSub, { recursive: true });
    const wsLinkOut = join(fixture.cwd, "link-out");
    await symlink(outsideSub, wsLinkOut);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return false;
      },
    });

    const outToIn = await authorize({
      workspace,
      event: makeWriteEventFromPath(outsideLinkIn),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(outToIn.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    const shellDotDot = await authorize({
      workspace,
      event: makeBashEventFromCommand("touch link-out/../escaped.txt"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(shellDotDot.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});
