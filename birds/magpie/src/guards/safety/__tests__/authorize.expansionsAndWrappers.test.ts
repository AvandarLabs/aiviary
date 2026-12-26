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
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize shell expansions, ANSI-C escapes, and wrapper bypasses", () => {
  it("extracts nested command substitutions inside parameter and arithmetic expansions", async () => {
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

    const nestedSubCommands = [
      "echo $((0 + $(rm -rf /)))",
      "echo $(( (1 + (2)) + $(rm -rf /) ))",
      'echo "${X:-$(rm -rf /)}"',
      'echo "${X:-$(printf x > .env)}"',
      'echo "${X:-`rm -rf /`}"',
      `echo "\${X:-'$(rm -rf /)'}"`,
      'echo "${X:-${Y:-$(rm -rf /)}}"',
    ];
    for (const command of nestedSubCommands) {
      expect(
        parseShellActions({ command }).length,
        `expected extracted action for ${command}`,
      ).toBeGreaterThan(0);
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

    const benignExpansions = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        'echo $((1 + (2 * 3))) && echo "${HOME:-default}"',
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(benignExpansions.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("extracts command substitutions from unquoted brace and heredoc expansions", async () => {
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

    const refusedExpansions = [
      "echo ${X:-'}'$(rm -rf /)\"'\"} # \"",
      "echo ${X:-'}'$(printf x > .env)\"'\"} # \"",
      "echo ${X:-'}'`rm -rf /`\"'\"} # \"",
      "cat <<EOF\n${X:-'$(rm -rf /)'}\nEOF\n",
      "cat <<EOF\n${X:-'$(printf x > .env)'}\nEOF\n",
      `echo "$((0 + '$(rm -rf /)'))"`,
    ];
    for (const command of refusedExpansions) {
      expect(parseShellActions({ command }).length).toBeGreaterThan(0);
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
      "echo ${X:-'$(rm -rf /)'}",
      "cat <<'EOF'\n${X:-'$(rm -rf /)'}\nEOF\n",
    ]) {
      expect(parseShellActions({ command })).toEqual([]);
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
  });

  it("refuses hidden commands after comments or case clauses inside paren substitutions and allows benign ones", async () => {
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

    const refusedParenSubs = [
      'echo "$(true # )\nrm -rf /\n)"',
      'echo "$(# )\nprintf x > .env\n)"',
      'echo "$(case a in a) rm -rf / ;; esac)"',
      'echo "$(case a in (a|b) printf x > .env ;; esac)"',
      'echo "$(if true; then case a in a) rm -rf / ;; esac; fi)"',
      'echo "$(case a in a) rm -rf /)"',
    ];
    for (const command of refusedParenSubs) {
      expect(parseShellActions({ command }).length).toBeGreaterThan(0);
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
      'echo "$(echo foo#)"',
      'echo "$(echo case)"',
      'echo "$(case a in a) echo ok ;; esac)"',
    ]) {
      expect(parseShellActions({ command })).toEqual([]);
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
  });

  it("decodes ANSI-C escape sequences accurately and refuses escaped protected targets", async () => {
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
      "printf x > $'\\x2eenv'",
      "touch $'\\056env'",
      "$'\\x72m' -rf /",
      "$'\\u0072m' -rf /",
      "touch $'\\U0000002eenv'",
      "printf x > $'.env\\0.txt'",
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

    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("touch $'safe-file.txt'"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("blocks option-parsing and wrapper bypasses in env, sudo, git, bash/sh, xargs, find, exec, nice, timeout, and builtin", async () => {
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

    const refusedCommands = [
      'env -S"rm -rf /"',
      'env -iS "rm -rf /"',
      'env -iS"rm -rf /"',
      'env -S "rm -rf" /',
      "env -S 'rm\\s-rf\\s/'",
      "sudo FOO=1 -u root rm -rf /",
      "sudo -ne .env",
      `git --git-dir='${join(fixture.birdHome, ".git")}' reset --hard`,
      `git --git-dir '${join(fixture.birdHome, ".git")}' push --force origin main`,
      `git -C '${fixture.birdHome}' --work-tree '${fixture.cwd}' reset --hard`,
      "bash -o errexit -c 'rm -rf /'",
      "bash -c -- 'rm -rf /'",
      "bash -co errexit 'rm -rf /'",
      "bash +e -c 'rm -rf /'",
      "bash -O extglob -c 'rm -rf /'",
      "ls | xargs sudo rm -rf",
      "ls | xargs env -i rm -rf",
      "ls | xargs --max-args 1 rm",
      "ls | xargs --max-procs 4 rm",
      "ls | xargs --replace {} rm {}",
      "ls | xargs --replace rm {}",
      "ls | xargs --eof END rm",
      "ls | xargs --delimiter '\\n' rm",
      "ls | xargs --arg-file list.txt rm",
      "ls | xargs -0n 1 rm",
      "find . -exec sudo rm -rf {} \\;",
      "find . -exec env -i rm -rf {} +",
      "find . -ok sudo rm {} \\;",
      `env -- GIT_DIR='${join(fixture.birdHome, ".git")}' git reset --hard`,
      `env -i -- GIT_DIR='${join(fixture.birdHome, ".git")}' git clean -fd`,
      `env -- GIT_WORK_TREE='${fixture.birdHome}' git reset --hard`,
      `env 'GIT_DIR=${join(fixture.birdHome, ".git")}' git reset --hard`,
      `sudo -- GIT_DIR='${join(fixture.birdHome, ".git")}' git reset --hard`,
      "exec -ca myname rm -rf /",
      "exec -la myname rm -rf /",
      "nice --adjustment 10 rm -rf /",
      "nice --adjustment=10 rm -rf /",
      "timeout -vk 5 10 rm -rf /",
      "timeout -vs KILL 10 rm -rf /",
      "builtin eval 'rm -rf /'",
      "builtin -- eval 'rm -rf /'",
      "builtin command rm -rf /",
      "builtin exec rm -rf /",
      `builtin command cd '${fixture.birdHome}' && touch pwned.txt`,
      "ls | xargs builtin exec rm -rf",
      "find . -exec builtin exec rm -rf {} \\;",
    ];
    for (const command of refusedCommands) {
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

    const sudoCombinedChdir = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        `sudo -nD '${fixture.outsideDir}' touch f.txt`,
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(sudoCombinedChdir.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    confirm.mockClear();
    for (const command of [
      `git --git-dir='${join(fixture.birdHome, ".git")}' status`,
      "ls | xargs --max-args 1 grep rm",
      "find . -exec grep rm {} +",
      "builtin echo ok",
      "command -pv rm",
      "timeout -vk 5 10 echo ok",
      "nice --adjustment 10 echo ok",
      "exec -ca myname echo ok",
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
        `expected allow for ${command}`,
      ).toBe(false);
    }
    expect(confirm).not.toHaveBeenCalled();
  });
});
