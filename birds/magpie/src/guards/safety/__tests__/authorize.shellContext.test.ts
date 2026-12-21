import { symlink, writeFile } from "node:fs/promises";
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
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize shell directory context, control flow, and redirects", () => {
  it("allows routine mkdir/cd/touch inside workspace and confirms external non-existent base dirs", async () => {
    const fixture = await suite.makeFixture();
    await writeFile(join(fixture.cwd, "ok.txt"), "ok\n", "utf8");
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

    const routineAllowed = [
      "mkdir newdir && cd newdir && touch newfile.txt",
      "env -C newdir touch f.txt",
      "cp ok.txt newdir/",
      "mkdir newdir && cd newdir && echo hi | tee out.txt",
    ];
    for (const command of routineAllowed) {
      const decision = await authorize({
        workspace,
        event: makeBashEventFromCommand(command),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    }
    expect(confirm).not.toHaveBeenCalled();

    const outsideNew = join(fixture.outsideDir, "new");
    const outsideCd = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `mkdir -p '${outsideNew}' && cd '${outsideNew}' && touch f.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(outsideCd.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);

    confirm.mockClear();
    const envOutside = await authorize({
      workspace,
      event: makeBashEventFromCommand(`env -C '${outsideNew}' touch f.txt`),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(envOutside.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("refuses protected targets reached via newly created directory chains", async () => {
    const fixture = await suite.makeFixture();
    await writeFile(join(fixture.cwd, ".env"), "S=1\n", "utf8");
    await symlink(
      join(fixture.cwd, ".env"),
      join(fixture.cwd, "innocent-link"),
    );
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

    for (const command of [
      "mkdir newdir && cd newdir && touch ../innocent-link",
      "mkdir newdir && cd newdir && cp ../.env .",
    ]) {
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

  it("refuses mutations after conditional or control-flow cd branches", async () => {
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

    const conditionalCdBypassCommands = [
      `cd '${fixture.birdHome}' && echo ok || cd '${fixture.cwd}' && touch pwned.txt`,
      `cd .git && if false; then cd '${fixture.cwd}' && true; fi && touch config`,
      `cd '${fixture.birdHome}' && while false; do cd '${fixture.cwd}' && true; done && touch pwned.txt`,
      `cd '${fixture.birdHome}' && for x in ; do cd '${fixture.cwd}' && true; done && touch pwned.txt`,
      `cd '${fixture.birdHome}' && case a in a) touch pwned.txt ;; esac`,
      `cd '${fixture.birdHome}' && true; false && cd '${fixture.cwd}' && true; touch pwned.txt`,
      `cd '${fixture.birdHome}' && echo ok | cd '${fixture.cwd}' && touch pwned.txt`,
    ];
    for (const command of conditionalCdBypassCommands) {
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

    const benignControlFlow = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        "if true; then echo hi; fi && touch ok.txt",
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(benignControlFlow.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("preserves subshell cwd context across case pattern parentheses", async () => {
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

    const refusedSubshellCase = [
      `(cd '${fixture.birdHome}' && case a in a) touch pwned.txt ;; esac)`,
      `(cd '${fixture.birdHome}'; case a in a) touch pwned.txt ;; esac)`,
      "(cd .git && case x in x) printf pwned > config ;; esac)",
      `(cd '${fixture.birdHome}' && case a in (a|b) touch pwned.txt ;; esac)`,
      `(cd '${fixture.birdHome}' && case a in a) echo ok ;; b) touch pwned.txt ;; esac)`,
      `(cd '${fixture.birdHome}' && if true; then case a in a) touch pwned.txt ;; esac; fi)`,
      `(cd '${fixture.birdHome}' && { case a in a) touch pwned.txt ;; esac; })`,
    ];
    for (const command of refusedSubshellCase) {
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

    const outsideCase = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `(cd '${fixture.outsideDir}' && case a in a) touch ext.txt ;; esac) && touch local.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(outsideCase.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain("ext.txt");
  });

  it("evaluates shell redirects under shell cwd rather than env/sudo/git wrapper context", async () => {
    const fixture = await suite.makeFixture();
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

    for (const command of [
      `cd '${fixture.birdHome}' && env -C '${fixture.cwd}' echo x > pwned.txt`,
      `cd '${fixture.birdHome}' && sudo -D '${fixture.cwd}' echo x > pwned.txt`,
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

    for (const command of [
      `env -C '${fixture.outsideDir}' echo hi > local.txt`,
      "GIT_DIR=/nonexistent/git echo hi > local.txt",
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
      ).toBe(false);
    }
    expect(confirm).not.toHaveBeenCalled();

    const outsideShellRedirect = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `cd '${fixture.outsideDir}' && env -C '${fixture.cwd}' echo x > outside.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(outsideShellRedirect.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain(
      join(fixture.outsideDir, "outside.txt"),
    );

    confirm.mockClear();
    const mixedCmdAndRedirect = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `env -C '${fixture.outsideDir}' touch ext.txt > local.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(mixedCmdAndRedirect.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain(
      join(fixture.outsideDir, "ext.txt"),
    );
  });
});
