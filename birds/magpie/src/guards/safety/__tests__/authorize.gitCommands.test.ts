import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { parseShellActions } from "../parseShellActions/parseShellActions.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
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

describe("authorize guarded Git commands and subshell context", () => {
  it("confirms guarded git reset, clean, and force push commands", async () => {
    const fixture = await suite.makeFixture();
    await initTestGitRepo(fixture.cwd);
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

    const guardedGit = [
      "git reset --hard",
      "git clean -fd",
      "git push --force origin main",
      "git push --force-with-lease origin main",
      "git push --force-if-includes origin main",
      "git push origin +HEAD:main",
    ];
    for (const command of guardedGit) {
      const decision = await authorize({
        workspace,
        event: makeBashEventFromCommand(command),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected confirmed allow for ${command}`).toBe(
        false,
      );
    }
    expect(confirm).toHaveBeenCalledTimes(guardedGit.length);

    confirm.mockClear();
    const dotReset = await authorize({
      workspace,
      event: makeBashEventFromCommand("git -C . reset --hard"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(dotReset.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[0] ?? "")).toContain(
      "git reset --hard",
    );
  });

  it("refuses guarded git commands targeting protected roots, unquoted heredocs, and malformed flags", async () => {
    const fixture = await suite.makeFixture();
    await initTestGitRepo(fixture.cwd);
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await mkdir(join(fixture.cwd, "dest"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", ".env"), "K=1\n", "utf8");

    const bareRepo = join(fixture.outsideDir, "bare-admin");
    await mkdir(bareRepo, { recursive: true });
    await runTestGit(bareRepo, ["init", "--bare"]);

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

    const refusedEdgeCommands = [
      `git -C '${fixture.birdHome}' reset --hard`,
      "git clean -fd .env",
      "cat <<EOF > out.txt\n$(rm -rf /)\nEOF\n",
      "cd ~/sub && cd child && touch inside-home.txt",
      "cp -rt dest sub/.env",
      'touch "prefix"{a,b}.txt',
      `printf x > '${join(bareRepo, "HEAD")}'`,
    ];
    for (const command of refusedEdgeCommands) {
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
        `expected refuse for ${command}`,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();

    const subshellCd = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `(cd '${fixture.outsideDir}' && touch ext.txt) && touch local.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(subshellCd.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    const brokenGitDir = join(fixture.root, "broken-git");
    await mkdir(brokenGitDir, { recursive: true });
    await writeFile(join(brokenGitDir, ".git"), "gitdir: /nonexistent/path\n");
    const brokenWs = await createWorkspace({
      cwd: brokenGitDir,
      packageDir: fixture.packageDir,
    });
    expect(brokenWs.git.status).toBe("error");
  });

  it("classifies git push --mirror as destructive and denies in headless mode", async () => {
    expect(parseShellActions({ command: "git push --mirror origin" })).toEqual([
      expect.objectContaining({
        kind: "git-force-push",
        destructive: true,
        alwaysConfirm: true,
      }),
    ]);
    expect(parseShellActions({ command: "git push --mirror" })).toEqual([
      expect.objectContaining({
        kind: "git-force-push",
        destructive: true,
        alwaysConfirm: true,
      }),
    ]);

    const fixture = await suite.makeFixture();
    await initTestGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    const headless = createFakeSafetyContext({
      cwd: fixture.cwd,
      mode: "print",
      hasUI: false,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("git push --mirror origin"),
          ctx: headless.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(headless.confirm).not.toHaveBeenCalled();

    const interactive = createFakeSafetyContext({
      cwd: fixture.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("git push --mirror origin"),
          ctx: interactive.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(interactive.confirm).toHaveBeenCalledTimes(1);
  });
});
