import { symlink } from "node:fs/promises";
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

describe("createWorkspace", () => {
  it("validates launch and launch-<16 hex> layouts and derives sibling dirs", async () => {
    const plain = await suite.makeFixture({ launchName: "launch" });
    const plainWs = await createWorkspace({
      cwd: plain.cwd,
      packageDir: plain.packageDir,
    });
    expect(plainWs.cwd).toBe(plain.cwd);
    expect(plainWs.birdHome).toBe(plain.birdHome);
    expect(plainWs.childHome).toBe(plain.childHome);
    expect(plainWs.tmpDir).toBe(plain.tmpDir);
    expect(plainWs.git.status).toBe("none");

    const hex = await suite.makeFixture({
      launchName: "launch-0123456789abcdef",
    });
    const hexWs = await createWorkspace({
      cwd: hex.cwd,
      packageDir: hex.packageDir,
    });
    expect(hexWs.birdHome).toBe(hex.birdHome);
    expect(hexWs.childHome).toBe(hex.childHome);
    expect(hexWs.tmpDir).toBe(hex.tmpDir);
  });

  it("rejects invalid launch names, relative paths, and symlinked packageDir", async () => {
    const badHex = await suite.makeFixture({
      launchName: "launch-0123456789ABCDEF",
    });
    await expect(
      createWorkspace({ cwd: badHex.cwd, packageDir: badHex.packageDir }),
    ).rejects.toThrow();

    const shortHex = await suite.makeFixture({ launchName: "launch-0123" });
    await expect(
      createWorkspace({ cwd: shortHex.cwd, packageDir: shortHex.packageDir }),
    ).rejects.toThrow();

    const rel = await suite.makeFixture();
    await expect(
      createWorkspace({ cwd: rel.cwd, packageDir: "launch/package" }),
    ).rejects.toThrow();

    const linkRoot = join(rel.root, "linked-bird-home");
    await symlink(rel.birdHome, linkRoot);
    await expect(
      createWorkspace({
        cwd: rel.cwd,
        packageDir: join(linkRoot, "launch", "package"),
      }),
    ).rejects.toThrow();
  });

  it("discovers repository and linked worktree Git admin roots", async () => {
    const fixture = await suite.makeFixture();
    const mainRepo = join(fixture.root, "main-repo");
    const worktreeDir = join(fixture.root, "wt-branch");
    await initTestGitRepo(mainRepo);
    await runTestGit(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feature",
      worktreeDir,
    ]);

    const workspace = await createWorkspace({
      cwd: worktreeDir,
      packageDir: fixture.packageDir,
    });
    expect(workspace.git.status).toBe("repo");
    if (workspace.git.status === "repo") {
      expect(workspace.git.topLevel).toBe(worktreeDir);
      expect(workspace.git.gitCommonDir).toBe(join(mainRepo, ".git"));
      expect(workspace.git.gitDir).toContain(
        join(mainRepo, ".git", "worktrees"),
      );
    }
  });
});

describe("parseShellActions", () => {
  it.each([
    {
      name: "inert quoted text and heredoc body",
      command:
        "echo 'rm -rf /' && echo \"git push --force\" && printf 'x > .env\\n'",
      expectedKinds: [],
    },
    {
      name: "benign reads, pipelines, and builds",
      command:
        "git status && cat src/app.ts | grep foo | wc -l && command -v rm",
      expectedKinds: [],
    },
    {
      name: "fd duplication and /dev/null sinks",
      command: "pnpm test 2>&1 >/dev/null && ls >&2 && echo ok &>/dev/null",
      expectedKinds: [],
    },
    {
      name: "dry-run git clean and non-hard reset and normal push",
      command:
        "git clean -n && git reset --soft HEAD~1 && git push origin main",
      expectedKinds: [],
    },
    {
      name: "single-quoted heredoc containing destructive text",
      command: "cat <<'EOF'\nrm -rf /\ngit push --force\nEOF\n",
      expectedKinds: [],
    },
    {
      name: "sudo and env prefixes with quoted paths and redirect",
      command:
        "env -i -u PATH FOO=1 sudo -n -u root -- /bin/rm -rf 'old dir' && printf x > .env.local",
      expectedKinds: ["delete-recursive", "redirect"],
    },
    {
      name: "newline list and pipeline with tee, touch, and mkdir",
      command: "echo hi | tee out.txt\ntouch a.txt && mkdir -p sub/dir",
      expectedKinds: ["write", "write", "write"],
    },
    {
      name: "double-dash treats -r as literal filename, not recursive flag",
      command: "rm -f -- -r",
      expectedKinds: ["delete"],
    },
    {
      name: "both sides of mv including -t target directory",
      command: "mv a.txt b.txt && mv -t dest c.txt d.txt",
      expectedKinds: [
        "move-source",
        "move-dest",
        "move-source",
        "move-source",
        "move-dest",
      ],
    },
    {
      name: "cp destinations including -t and --parents",
      command:
        "cp sub/a.txt . && cp -t dest one.txt two.txt && cp --parents sub/b.txt dest",
      expectedKinds: ["copy-dest", "copy-dest", "copy-dest"],
    },
    {
      name: "git global options with reset --hard, forced clean, and force pushes",
      command: [
        "git -C repo -c advice.detachedHead=false --no-pager reset --hard HEAD~1",
        "git --no-optional-locks clean -dfx",
        "git push --force-with-lease=refs/heads/main:abc origin main",
        "git push -uf origin main",
        "git push origin +HEAD:main",
        "git push --repo=upstream origin +main",
      ].join(" && "),
      expectedKinds: [
        "git-reset-hard",
        "git-clean-force",
        "git-force-push",
        "git-force-push",
        "git-force-push",
        "git-force-push",
      ],
    },
    {
      name: "embedded command substitution inside double quotes",
      command: 'echo "$(rm -rf /)"',
      expectedKinds: ["delete-recursive"],
    },
    {
      name: "bare >& output redirect to filename",
      command: "echo secret >& .env",
      expectedKinds: ["redirect"],
    },
    {
      name: "unresolved risky expansion, redirect, xargs, and changed cwd context",
      command:
        'rm -rf $TARGET && printf x > "$OUT" && cd "$DIR" && touch f.txt',
      expectedKinds: ["unresolved", "unresolved", "unresolved"],
    },
    {
      name: "unresolved git flags and push refspec and xargs rm",
      command:
        'git reset "$MODE" && git push origin "$REF" && ls | xargs rm -rf',
      expectedKinds: ["unresolved", "unresolved", "unresolved"],
    },
  ])(
    "classifies $name into expected action kinds",
    ({ command, expectedKinds }) => {
      const actions = parseShellActions({ command });
      expect(
        actions.map((action) => {
          return action.kind;
        }),
      ).toEqual(expectedKinds);
    },
  );

  it("retains GNU mkdir directory operands after -Z and --context options", async () => {
    const parserCases = [
      { command: "mkdir -Z .env", expectedTargets: [".env"] },
      { command: "mkdir --context .env", expectedTargets: [".env"] },
      {
        command: "mkdir --context=system_u:object_r:tmp_t:s0 /outside/dir",
        expectedTargets: ["/outside/dir"],
      },
      { command: "mkdir -pZ /outside/dir", expectedTargets: ["/outside/dir"] },
      { command: "mkdir -m 0755 sub/dir", expectedTargets: ["sub/dir"] },
      { command: "mkdir -pm 0755 sub/dir", expectedTargets: ["sub/dir"] },
      { command: "mkdir -pm0755 sub/dir", expectedTargets: ["sub/dir"] },
    ];

    parserCases.forEach(({ command, expectedTargets }) => {
      const actions = parseShellActions({ command });
      expect(
        actions.map((action) => {
          return action.target;
        }),
        `targets for ${command}`,
      ).toEqual(expectedTargets);
    });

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

    for (const command of ["mkdir -Z .env", "mkdir --context .env"]) {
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
});
