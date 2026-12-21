import { chmod, link, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "./paths.ts";
import {
  discoverGitRoots,
  discoverGitWorktreeRoot,
  inspectGitAdminRoot,
} from "./pathsGitHelpers.ts";
import { findProtectedDescendant } from "./pathsResolverHelpers.ts";
import { authorize } from "./safety.ts";
import { formatConfirmPrompt } from "./safetyConfirmHelpers.ts";
import {
  createBashEvent,
  createEditEvent,
  createFakeSafetyContext,
  createSafetyTempFixture,
  createWriteEvent,
  initTestGitRepo,
  runTestGit,
} from "./safetyTestHelpers.ts";
import type { SafetyTempFixture } from "./safetyTestHelpers.ts";
import { parseShellActions } from "./shellActions.ts";

const fixtures: SafetyTempFixture[] = [];
const chmodTargets: Array<{ targetPath: string; mode: number }> = [];

async function _populateEmptyFiles(
  baseDir: string,
  fileCount: number,
  bucketSize = 250,
): Promise<void> {
  const bucketCount = Math.ceil(fileCount / bucketSize);
  await Promise.all(
    Array.from({ length: bucketCount }, (_unused, bucketIndex) => {
      return mkdir(join(baseDir, `bucket-${bucketIndex}`), {
        recursive: true,
      });
    }),
  );
  for (let start = 0; start < fileCount; start += 200) {
    const end = Math.min(start + 200, fileCount);
    const writes: Array<Promise<void>> = [];
    for (let fileIndex = start; fileIndex < end; fileIndex += 1) {
      const bucketIndex = Math.floor(fileIndex / bucketSize);
      writes.push(
        writeFile(
          join(baseDir, `bucket-${bucketIndex}`, `f-${fileIndex}.txt`),
          "",
          "utf8",
        ),
      );
    }
    await Promise.all(writes);
  }
}

async function _makeFixture(
  options?: Readonly<{ launchName?: string; cwdName?: string }>,
): Promise<SafetyTempFixture> {
  const fixture = await createSafetyTempFixture(options);
  fixtures.push(fixture);
  return fixture;
}

async function _runSequentially<TItem>(
  items: readonly TItem[],
  fn: (item: TItem) => Promise<void>,
): Promise<void> {
  await items.reduce<Promise<void>>(async (previous, item) => {
    await previous;
    await fn(item);
  }, Promise.resolve());
}

async function _createConsentFixture(): Promise<{
  fixture: SafetyTempFixture;
  externalFile: string;
  workspace: Awaited<ReturnType<typeof createWorkspace>>;
}> {
  const fixture = await _makeFixture();
  const externalFile = join(fixture.outsideDir, "out.txt");
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  return { fixture, externalFile, workspace };
}

function _createFakeDescendantIo(
  entries: ReadonlyArray<{ name: Buffer; isDir: boolean }>,
  onBufferOption: () => void,
) {
  let readIndex = 0;
  return {
    opendir: async (
      _directoryPath: string,
      options?: Readonly<{ encoding?: BufferEncoding | "buffer" }>,
    ) => {
      if (options?.encoding === "buffer") {
        onBufferOption();
      }
      return {
        read: async () => {
          const nextEntry = entries[readIndex];
          readIndex += 1;
          if (nextEntry === undefined) {
            return null;
          }
          return {
            name: nextEntry.name,
            isDirectory: () => {
              return nextEntry.isDir;
            },
            isSymbolicLink: () => {
              return false;
            },
          };
        },
        close: async () => {},
      };
    },
  };
}

async function _initLockedBareRepo(
  bareDir: string,
  subDirName: "objects" | "refs",
  mode: number,
  emptyStore = false,
): Promise<void> {
  await mkdir(bareDir, { recursive: true });
  await runTestGit(bareDir, ["init", "--bare"]);
  if (emptyStore && subDirName === "objects") {
    await Promise.all([
      rm(join(bareDir, "objects", "info"), { recursive: true, force: true }),
      rm(join(bareDir, "objects", "pack"), { recursive: true, force: true }),
    ]);
  }
  const lockedPath = join(bareDir, subDirName);
  await chmod(lockedPath, mode);
  chmodTargets.push({ targetPath: lockedPath, mode: 0o755 });
}

const _SIXTY_SECONDS_MS = () => {
  return 60_000;
};
const _ALWAYS_CURRENT = () => {
  return true;
};

async function _authorizeResetInDir(
  cwd: string,
  packageDir: string,
): Promise<{
  decision: Awaited<ReturnType<typeof authorize>>;
  confirm: ReturnType<typeof createFakeSafetyContext>["confirm"];
}> {
  const workspace = await createWorkspace({ cwd, packageDir });
  const { ctx, confirm } = createFakeSafetyContext({
    cwd,
    confirm: async () => {
      return true;
    },
  });
  const decision = await authorize({
    workspace,
    event: createBashEvent("git reset --hard"),
    ctx,
    remainingMs: () => {
      return 60_000;
    },
    isCurrent: () => {
      return true;
    },
  });
  return { decision, confirm };
}

afterEach(async () => {
  await Promise.all(
    chmodTargets.splice(0).map(async ({ targetPath, mode }) => {
      try {
        await chmod(targetPath, mode);
      } catch {
        // Ignore already-deleted paths during cleanup.
      }
    }),
  );
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
});

describe("createWorkspace", () => {
  it("validates launch and launch-<16 hex> layouts and derives sibling dirs", async () => {
    const plain = await _makeFixture({ launchName: "launch" });
    const plainWs = await createWorkspace({
      cwd: plain.cwd,
      packageDir: plain.packageDir,
    });
    expect(plainWs.cwd).toBe(plain.cwd);
    expect(plainWs.birdHome).toBe(plain.birdHome);
    expect(plainWs.childHome).toBe(plain.childHome);
    expect(plainWs.tmpDir).toBe(plain.tmpDir);
    expect(plainWs.git.status).toBe("none");

    const hex = await _makeFixture({ launchName: "launch-0123456789abcdef" });
    const hexWs = await createWorkspace({
      cwd: hex.cwd,
      packageDir: hex.packageDir,
    });
    expect(hexWs.birdHome).toBe(hex.birdHome);
    expect(hexWs.childHome).toBe(hex.childHome);
    expect(hexWs.tmpDir).toBe(hex.tmpDir);
  });

  it("rejects invalid launch names, relative paths, and symlinked packageDir", async () => {
    const badHex = await _makeFixture({
      launchName: "launch-0123456789ABCDEF",
    });
    await expect(
      createWorkspace({ cwd: badHex.cwd, packageDir: badHex.packageDir }),
    ).rejects.toThrow();

    const shortHex = await _makeFixture({ launchName: "launch-0123" });
    await expect(
      createWorkspace({ cwd: shortHex.cwd, packageDir: shortHex.packageDir }),
    ).rejects.toThrow();

    const rel = await _makeFixture();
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
    const fixture = await _makeFixture();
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
      command: "cp sub/a.txt . && cp -t dest one.txt two.txt",
      expectedKinds: ["copy-dest", "copy-dest"],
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
  ])("parses $name", ({ command, expectedKinds }) => {
    const actions = parseShellActions(command);
    expect(
      actions.map((action) => {
        return action.kind;
      }),
    ).toEqual(expectedKinds);
  });
});

describe("authorize file target safety and aliases", () => {
  it("refuses root, workspace root, bird home, Git metadata, and sensitive components", async () => {
    const fixture = await _makeFixture();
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
    const fsRoot = parse(fixture.cwd).root;

    const refusedPaths = [
      fsRoot,
      ".",
      fixture.cwd,
      join(fixture.birdHome, "agent", "settings.json"),
      "~",
      "~/secret.txt",
      ".git/config",
      ".ssh/authorized_keys",
      "nested/.gnupg/secring.gpg",
      "sub/.aws/credentials",
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "file://evil.example/secret",
    ];

    await _runSequentially(refusedPaths, async (targetPath) => {
      const decision = await authorize({
        workspace,
        event: createWriteEvent(targetPath),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${targetPath}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("allows routine writes, rewrites, unread edits, non-mutating tools, and dotfile siblings", async () => {
    const fixture = await _makeFixture();
    const existing = join(fixture.cwd, "existing.txt");
    await writeFile(existing, "old\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({ cwd: fixture.cwd });

    const readEvent: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "tc-read-1",
      toolName: "read",
      input: { path: ".env" },
    };
    const readDecision = await authorize({
      workspace,
      event: readEvent,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(readDecision).toEqual({ block: false });

    const existingWrite = await authorize({
      workspace,
      event: createWriteEvent("existing.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(existingWrite).toMatchObject({
      block: false,
      target: { path: existing, exists: true },
    });
    expect(existingWrite.block).toBe(false);
    if (!existingWrite.block) {
      expect(typeof existingWrite.revalidate).toBe("function");
      expect(await existingWrite.revalidate?.()).toEqual({ ok: true });
    }

    const newChild = await authorize({
      workspace,
      event: createWriteEvent("nested/new-file.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(newChild).toMatchObject({
      block: false,
      target: {
        path: join(fixture.cwd, "nested", "new-file.txt"),
        exists: false,
      },
    });
    expect(newChild.block).toBe(false);
    if (!newChild.block) {
      expect(typeof newChild.revalidate).toBe("function");
      expect(await newChild.revalidate?.()).toEqual({ ok: true });
    }

    const dotSiblings = [".gitignore", ".github/ci.yml", ".envrc", "my.env"];
    await _runSequentially(dotSiblings, async (allowedPath) => {
      const decision = await authorize({
        workspace,
        event: createEditEvent(allowedPath),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${allowedPath}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms subdirectory cwd vs enclosing repo and prefix sibling paths", async () => {
    const fixture = await _makeFixture();
    const repoDir = join(fixture.root, "repo");
    const subCwd = join(repoDir, "packages", "app");
    const siblingPkg = join(repoDir, "packages", "other");
    const prefixSibling = join(repoDir, "packages", "app-extra");
    await initTestGitRepo(repoDir);
    await Promise.all([
      mkdir(subCwd, { recursive: true }),
      mkdir(siblingPkg, { recursive: true }),
      mkdir(prefixSibling, { recursive: true }),
    ]);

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

    const siblingDecision = await authorize({
      workspace,
      event: createWriteEvent(join(siblingPkg, "file.ts")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(siblingDecision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    const prefixDecision = await authorize({
      workspace,
      event: createWriteEvent(join(prefixSibling, "file.ts")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(prefixDecision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);

    const repoGitDecision = await authorize({
      workspace,
      event: createWriteEvent(join(repoDir, ".git", "HEAD")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(repoGitDecision.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("refuses protected symlinks in both directions, dangling links, and hard-link aliases", async () => {
    const fixture = await _makeFixture();
    const envFile = join(fixture.cwd, ".env");
    const safeFile = join(fixture.cwd, "safe.txt");
    await writeFile(envFile, "SECRET=1\n", "utf8");
    await writeFile(safeFile, "hello\n", "utf8");

    const linkToEnv = join(fixture.cwd, "innocent-link.txt");
    const envLinkToSafe = join(fixture.cwd, ".env.alias");
    const danglingLink = join(fixture.cwd, "dangling.txt");
    const hardLink = join(fixture.cwd, "hardlink.txt");
    await symlink(envFile, linkToEnv);
    await symlink(safeFile, envLinkToSafe);
    await symlink(join(fixture.cwd, "missing-target.txt"), danglingLink);
    await link(safeFile, hardLink);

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

    await _runSequentially(
      [linkToEnv, envLinkToSafe, danglingLink, hardLink, safeFile],
      async (target) => {
        const decision = await authorize({
          workspace,
          event: createWriteEvent(target),
          ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        });
        expect(decision.block, `expected refuse for ${target}`).toBe(true);
      },
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("mirrors pi file arguments while preserving shell literal semantics separately", async () => {
    const fixture = await _makeFixture();
    const spaceDir = join(fixture.cwd, "dir name");
    await symlink(fixture.outsideDir, spaceDir);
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

    const atEnvWrite = await authorize({
      workspace,
      event: createWriteEvent("@.env"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(atEnvWrite.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const atEnvShell = await authorize({
      workspace,
      event: createBashEvent("touch @.env"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(atEnvShell.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();

    const quotedTildeShell = await authorize({
      workspace,
      event: createBashEvent("touch '~/literal.txt'"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(quotedTildeShell.block).toBe(false);

    const unquotedTildeShell = await authorize({
      workspace,
      event: createBashEvent("touch ~/in-child-home.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(unquotedTildeShell.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const unicodeSpaceWrite = await authorize({
      workspace,
      event: createWriteEvent("dir\u00A0name/escaped.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(unicodeSpaceWrite.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    const unicodeSpaceShell = await authorize({
      workspace,
      event: createBashEvent("touch 'dir\u00A0name/local.txt'"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(unicodeSpaceShell.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    const fileUrlOutside = pathToFileURL(
      join(fixture.outsideDir, "via-url.txt"),
    ).href;
    const urlDecision = await authorize({
      workspace,
      event: createWriteEvent(`@${fileUrlOutside}`),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(urlDecision.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("respects host filesystem case aliases", async () => {
    const fixture = await _makeFixture({ cwdName: "MixedCaseWorkspace" });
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

    if (workspace.isCaseInsensitive) {
      const upperEnv = await authorize({
        workspace,
        event: createWriteEvent(".ENV.LOCAL"),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(upperEnv.block).toBe(true);
      expect(confirm).not.toHaveBeenCalled();

      const lowerWsChild = await authorize({
        workspace,
        event: createWriteEvent(
          join(fixture.root, "mixedcaseworkspace", "ok.txt"),
        ),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(lowerWsChild.block).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
    } else {
      const upperEnv = await authorize({
        workspace,
        event: createWriteEvent(".ENV.LOCAL"),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(upperEnv.block).toBe(false);
    }
  });

  it("blocks when a target is swapped while waiting for confirmation", async () => {
    const fixture = await _makeFixture();
    const externalTarget = join(fixture.outsideDir, "target.txt");
    const envTarget = join(fixture.cwd, ".env");
    await writeFile(externalTarget, "before\n", "utf8");
    await writeFile(envTarget, "SECRET=1\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(externalTarget);
        await symlink(envTarget, externalTarget);
        return true;
      },
    });

    const decision = await authorize({
      workspace,
      event: createWriteEvent(externalTarget),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decision.block).toBe(true);
  });
});

describe("authorize bash safety, compound consent, and UI contracts", () => {
  it("refuses compound bash before asking for consent when any action is refused", async () => {
    const fixture = await _makeFixture();
    await mkdir(join(fixture.cwd, "old dir"), { recursive: true });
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

    const decision = await authorize({
      workspace,
      event: createBashEvent(
        "sudo /bin/rm -rf 'old dir' && printf x > .env.local",
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses destructive ancestors including linked worktree main repo and protected descendants", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(refusedCommands, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("handles cp implicit children and both sides of mv accurately", async () => {
    const fixture = await _makeFixture();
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

    const allowCopyToCwd = await authorize({
      workspace,
      event: createBashEvent("cp sub/ok.txt ."),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(allowCopyToCwd.block).toBe(false);

    const allowCopyFromOutside = await authorize({
      workspace,
      event: createBashEvent(
        `cp '${join(fixture.outsideDir, "tmpl.txt")}' local.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(allowCopyFromOutside.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();

    const refuseImplicitEnv = await authorize({
      workspace,
      event: createBashEvent("cp sub/.env dest"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(refuseImplicitEnv.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const refuseImplicitEnvCwd = await authorize({
      workspace,
      event: createBashEvent("cp sub/.env ."),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(refuseImplicitEnvCwd.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const confirmMoveFromOutside = await authorize({
      workspace,
      event: createBashEvent(
        `mv '${join(fixture.outsideDir, "tmpl.txt")}' local.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(confirmMoveFromOutside.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("requires separate approvals per destructive operation and blocks when second is declined", async () => {
    const fixture = await _makeFixture();
    await mkdir(join(fixture.cwd, "dir1"), { recursive: true });
    await mkdir(join(fixture.cwd, "dir2"), { recursive: true });
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    let calls = 0;
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        calls += 1;
        return calls === 1;
      },
    });

    const decision = await authorize({
      workspace,
      event: createBashEvent("rm -rf dir1 && rm -rf dir2"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  describe("consent dialog mode, timeout, literal true, escaping, and liveness contracts", () => {
    it("caps rpc confirm timeout, forwards abort signal, and never caches prior approvals", async () => {
      const { fixture, externalFile, workspace } =
        await _createConsentFixture();
      const controller = new AbortController();
      const rpc = createFakeSafetyContext({
        cwd: fixture.cwd,
        mode: "rpc",
        hasUI: true,
        signal: controller.signal,
        confirm: async () => {
          return true;
        },
      });
      const first = await authorize({
        workspace,
        event: createWriteEvent(externalFile),
        ctx: rpc.ctx,
        remainingMs: () => {
          return 900_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(first.block).toBe(false);
      expect(rpc.confirm).toHaveBeenCalledWith(
        expect.stringContaining("write"),
        expect.stringContaining(externalFile),
        { signal: controller.signal, timeout: 60_000 },
      );

      const second = await authorize({
        workspace,
        event: createWriteEvent(externalFile),
        ctx: rpc.ctx,
        remainingMs: () => {
          return 12_500;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(second.block).toBe(false);
      expect(rpc.confirm).toHaveBeenCalledTimes(2);
      expect(rpc.confirm).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(String),
        { signal: controller.signal, timeout: 12_500 },
      );
    });

    it("denies headless print and json modes without prompting even when hasUI is true", async () => {
      const { fixture, externalFile, workspace } =
        await _createConsentFixture();
      await _runSequentially(["print", "json"] as const, async (mode) => {
        const headless = createFakeSafetyContext({
          cwd: fixture.cwd,
          mode,
          hasUI: true,
          confirm: async () => {
            return true;
          },
        });
        const decision = await authorize({
          workspace,
          event: createWriteEvent(externalFile),
          ctx: headless.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        });
        expect(decision.block).toBe(true);
        expect(headless.confirm).not.toHaveBeenCalled();
      });
    });

    it("blocks non-boolean truthy confirm results and throwing confirm dialogs", async () => {
      const { fixture, externalFile, workspace } =
        await _createConsentFixture();
      const truthyNonBool = createFakeSafetyContext({
        cwd: fixture.cwd,
        confirm: async () => {
          return "true";
        },
      });
      const throwingConfirm = createFakeSafetyContext({
        cwd: fixture.cwd,
        confirm: async () => {
          throw new Error("dialog crashed");
        },
      });
      await _runSequentially(
        [truthyNonBool.ctx, throwingConfirm.ctx],
        async (ctx) => {
          const decision = await authorize({
            workspace,
            event: createWriteEvent(externalFile),
            ctx,
            remainingMs: () => {
              return 60_000;
            },
            isCurrent: () => {
              return true;
            },
          });
          expect(decision.block).toBe(true);
        },
      );
    });

    it("blocks when session stops being current while awaiting confirmation", async () => {
      const { fixture, externalFile, workspace } =
        await _createConsentFixture();
      const staleSession = createFakeSafetyContext({
        cwd: fixture.cwd,
        confirm: async () => {
          return true;
        },
      });
      let current = true;
      const stale = await authorize({
        workspace,
        event: createWriteEvent(externalFile),
        ctx: {
          ...staleSession.ctx,
          ui: {
            ...staleSession.ctx.ui,
            confirm: async () => {
              current = false;
              return true;
            },
          },
        },
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return current;
        },
      });
      expect(stale.block).toBe(true);
    });

    it("escapes control and bidi characters before presenting a confirm dialog", async () => {
      const { fixture, workspace } = await _createConsentFixture();
      const escapeCheck = createFakeSafetyContext({
        cwd: fixture.cwd,
        confirm: async () => {
          return true;
        },
      });
      const controlTarget = join(
        fixture.outsideDir,
        "bad\x1b[31m\n\u202Ename.txt",
      );
      await authorize({
        workspace,
        event: createWriteEvent(controlTarget),
        ctx: escapeCheck.ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      const shownMessage = String(escapeCheck.confirm.mock.calls[0]?.[1] ?? "");
      expect(shownMessage).not.toContain("\x1b");
      expect(shownMessage).not.toContain("\u202E");
      expect(shownMessage).toContain("\\x1b");
      expect(shownMessage).toContain("\\u202e");
    });

    it("blocks targets exceeding display bounds without prompting and fails closed on throwing callbacks", async () => {
      const { fixture, workspace } = await _createConsentFixture();
      const hugeTarget = join(fixture.outsideDir, "a".repeat(400));
      const hugeCtx = createFakeSafetyContext({
        cwd: fixture.cwd,
        confirm: async () => {
          return true;
        },
      });
      const hugeDecision = await authorize({
        workspace,
        event: createWriteEvent(hugeTarget),
        ctx: hugeCtx.ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(hugeDecision.block).toBe(true);
      expect(hugeCtx.confirm).not.toHaveBeenCalled();

      const throwingCallback = await authorize({
        workspace,
        event: createWriteEvent("ok.txt"),
        ctx: hugeCtx.ctx,
        remainingMs: () => {
          throw new Error("clock exploded");
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(throwingCallback.block).toBe(true);
    });
  });

  it("blocks intermediate protected symlink hops, symlink loops, dangling dirs, and percent-encoded file URLs", async () => {
    const fixture = await _makeFixture();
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

    const refusedTargets = [
      hop1,
      loopA,
      join(danglingDir, "child.txt"),
      "file:///%2eenv",
    ];
    await _runSequentially(refusedTargets, async (target) => {
      const decision = await authorize({
        workspace,
        event: createWriteEvent(target),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${target}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms outside-to-inside symlinks and shell .. traversal after symlinks", async () => {
    const fixture = await _makeFixture();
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
      event: createWriteEvent(outsideLinkIn),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(outToIn.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    const shellDotDot = await authorize({
      workspace,
      event: createBashEvent("touch link-out/../escaped.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(shellDotDot.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("blocks target swaps to another external file, bash swaps, and post-wait abort or exhaustion", async () => {
    const fixture = await _makeFixture();
    const extA = join(fixture.outsideDir, "a.txt");
    const extB = join(fixture.outsideDir, "b.txt");
    const extDir = join(fixture.outsideDir, "dir-a");
    const extDirB = join(fixture.outsideDir, "dir-b");
    await writeFile(extA, "a\n", "utf8");
    await writeFile(extB, "b\n", "utf8");
    await mkdir(extDir, { recursive: true });
    await mkdir(extDirB, { recursive: true });
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    const swapToB = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(extA);
        await symlink(extB, extA);
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: createWriteEvent(extA),
          ctx: swapToB.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);

    const swapBash = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(extDir, { recursive: true });
        await symlink(extDirB, extDir);
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: createBashEvent(`rm -rf '${extDir}'`),
          ctx: swapBash.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);

    const abortCtrl = new AbortController();
    const abortMid = createFakeSafetyContext({
      cwd: fixture.cwd,
      signal: abortCtrl.signal,
      confirm: async () => {
        abortCtrl.abort();
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: createWriteEvent(extB),
          ctx: abortMid.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);

    let timeLeft = 5_000;
    const expireMid = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        timeLeft = 0;
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: createWriteEvent(extB),
          ctx: expireMid.ctx,
          remainingMs: () => {
            return timeLeft;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);

    const noUi = createFakeSafetyContext({
      cwd: fixture.cwd,
      hasUI: false,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: createWriteEvent(extB),
          ctx: noUi.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);
    expect(noUi.confirm).not.toHaveBeenCalled();

    const missingConfirm = createFakeSafetyContext({
      cwd: fixture.cwd,
      omitConfirm: true,
    });
    expect(
      (
        await authorize({
          workspace,
          event: createWriteEvent(extB),
          ctx: missingConfirm.ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        })
      ).block,
    ).toBe(true);
  });

  it("handles guarded git commands, malformed git, bare repos, subshell cd, unquoted heredocs, and combined flags", async () => {
    const fixture = await _makeFixture();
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

    const guardedGit = [
      "git reset --hard",
      "git clean -fd",
      "git push --force origin main",
      "git push --force-with-lease origin main",
      "git push --force-if-includes origin main",
      "git push origin +HEAD:main",
    ];
    await _runSequentially(guardedGit, async (cmd) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(cmd),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected confirmed allow for ${cmd}`).toBe(false);
    });
    expect(confirm).toHaveBeenCalledTimes(guardedGit.length);

    confirm.mockClear();
    const refusedEdgeCommands = [
      `git -C '${fixture.birdHome}' reset --hard`,
      "git clean -fd .env",
      "cat <<EOF > out.txt\n$(rm -rf /)\nEOF\n",
      "cd ~/sub && cd child && touch inside-home.txt",
      "cp -rt dest sub/.env",
      'touch "prefix"{a,b}.txt',
      `printf x > '${join(bareRepo, "HEAD")}'`,
    ];
    await _runSequentially(refusedEdgeCommands, async (cmd) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(cmd),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${cmd}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const subshellCd = await authorize({
      workspace,
      event: createBashEvent(
        `(cd '${fixture.outsideDir}' && touch ext.txt) && touch local.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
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

  it("allows routine mkdir && cd && touch and handles non-existent base dirs without crashing", async () => {
    const fixture = await _makeFixture();
    await writeFile(join(fixture.cwd, ".env"), "S=1\n", "utf8");
    await writeFile(join(fixture.cwd, "ok.txt"), "ok\n", "utf8");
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

    const routineAllowed = [
      "mkdir newdir && cd newdir && touch newfile.txt",
      "env -C newdir touch f.txt",
      "cp ok.txt newdir/",
      "mkdir newdir && cd newdir && echo hi | tee out.txt",
    ];
    await _runSequentially(routineAllowed, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();

    const outsideNew = join(fixture.outsideDir, "new");
    const outsideCd = await authorize({
      workspace,
      event: createBashEvent(
        `mkdir -p '${outsideNew}' && cd '${outsideNew}' && touch f.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(outsideCd.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);

    confirm.mockClear();
    const envOutside = await authorize({
      workspace,
      event: createBashEvent(`env -C '${outsideNew}' touch f.txt`),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(envOutside.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    confirm.mockClear();
    const refusedViaNewDir = [
      "mkdir newdir && cd newdir && touch ../innocent-link",
      "mkdir newdir && cd newdir && cp ../.env .",
    ];
    await _runSequentially(refusedViaNewDir, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses mutations after conditional or control-flow cd branches", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(conditionalCdBypassCommands, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignControlFlow = await authorize({
      workspace,
      event: createBashEvent("if true; then echo hi; fi && touch ok.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(benignControlFlow.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("extracts nested command substitutions inside parameter and arithmetic expansions", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(nestedSubCommands, async (command) => {
      expect(
        parseShellActions(command).length,
        `expected extracted action for ${command}`,
      ).toBeGreaterThan(0);
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignExpansions = await authorize({
      workspace,
      event: createBashEvent(
        'echo $((1 + (2 * 3))) && echo "${HOME:-default}"',
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(benignExpansions.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("blocks option-parsing bypasses in env, sudo, git, bash/sh, xargs, and find", async () => {
    const fixture = await _makeFixture();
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

    const refusedOptionBypasses = [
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
    ];
    await _runSequentially(refusedOptionBypasses, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const sudoCombinedChdir = await authorize({
      workspace,
      event: createBashEvent(`sudo -nD '${fixture.outsideDir}' touch f.txt`),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(sudoCombinedChdir.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    confirm.mockClear();
    const benignOptionCommands = [
      `git --git-dir='${join(fixture.birdHome, ".git")}' status`,
      "ls | xargs --max-args 1 grep rm",
      "find . -exec grep rm {} +",
    ];
    await _runSequentially(benignOptionCommands, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("decodes ANSI-C escape sequences accurately and refuses escaped protected targets", async () => {
    const fixture = await _makeFixture();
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

    const refusedAnsiC = [
      "printf x > $'\\x2eenv'",
      "touch $'\\056env'",
      "$'\\x72m' -rf /",
      "$'\\u0072m' -rf /",
      "touch $'\\U0000002eenv'",
      "printf x > $'.env\\0.txt'",
    ];
    await _runSequentially(refusedAnsiC, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignAnsiC = await authorize({
      workspace,
      event: createBashEvent("touch $'safe-file.txt'"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(benignAnsiC.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses new nested files inside external bare Git repositories", async () => {
    const fixture = await _makeFixture();
    const bareRepo = join(fixture.outsideDir, "bare-nested");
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

    const nestedWrite = await authorize({
      workspace,
      event: createWriteEvent(join(bareRepo, "newsub", "file.txt")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(nestedWrite.block).toBe(true);

    const deepWrite = await authorize({
      workspace,
      event: createWriteEvent(join(bareRepo, "newsub", "deep", "file.txt")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(deepWrite.block).toBe(true);

    const shellNested = await authorize({
      workspace,
      event: createBashEvent(
        `mkdir -p '${join(bareRepo, "newsub")}' && cd '${join(bareRepo, "newsub")}' && touch file.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(shellNested.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("preserves and escapes leading and trailing whitespace in confirmation targets", async () => {
    const fixture = await _makeFixture();
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const plainTarget = join(fixture.outsideDir, "tricky.txt");
    const newlineTarget = `${plainTarget}\n`;
    const tabTarget = `${plainTarget}\t`;
    const spaceTarget = `${plainTarget} `;

    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    await _runSequentially(
      [plainTarget, newlineTarget, tabTarget, spaceTarget],
      async (targetPath) => {
        const decision = await authorize({
          workspace,
          event: createWriteEvent(targetPath),
          ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        });
        expect(decision.block).toBe(false);
      },
    );

    const shownPlain = String(confirm.mock.calls[0]?.[1] ?? "");
    const shownNewline = String(confirm.mock.calls[1]?.[1] ?? "");
    const shownTab = String(confirm.mock.calls[2]?.[1] ?? "");
    const shownSpace = String(confirm.mock.calls[3]?.[1] ?? "");
    expect(shownNewline).not.toBe(shownPlain);
    expect(shownNewline).toContain("tricky.txt\\n");
    expect(shownTab).not.toBe(shownPlain);
    expect(shownTab).toContain("tricky.txt\\t");
    expect(shownSpace).not.toBe(shownPlain);
    expect(shownSpace).toContain("tricky.txt\\x20");

    const whitespaceOnly = formatConfirmPrompt({
      action: "write outside workspace",
      target: "  \n\t  ",
    });
    expect(whitespaceOnly.ok).toBe(false);
  });

  it("preserves subshell cwd context across case pattern parentheses", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(refusedSubshellCase, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const outsideCase = await authorize({
      workspace,
      event: createBashEvent(
        `(cd '${fixture.outsideDir}' && case a in a) touch ext.txt ;; esac) && touch local.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(outsideCase.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain("ext.txt");
  });

  it("extracts command substitutions from unquoted brace and heredoc expansions", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(refusedExpansions, async (command) => {
      expect(
        parseShellActions(command).length,
        `expected extracted action for ${command}`,
      ).toBeGreaterThan(0);
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignExpansions = [
      "echo ${X:-'$(rm -rf /)'}",
      "cat <<'EOF'\n${X:-'$(rm -rf /)'}\nEOF\n",
    ];
    await _runSequentially(benignExpansions, async (command) => {
      expect(parseShellActions(command)).toEqual([]);
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("handles comments and case statements inside paren command substitutions", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(refusedParenSubs, async (command) => {
      expect(
        parseShellActions(command).length,
        `expected extracted action for ${command}`,
      ).toBeGreaterThan(0);
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignParenSubs = [
      'echo "$(echo foo#)"',
      'echo "$(echo case)"',
      'echo "$(case a in a) echo ok ;; esac)"',
    ];
    await _runSequentially(benignParenSubs, async (command) => {
      expect(parseShellActions(command)).toEqual([]);
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("blocks remaining wrapper bypasses in env, sudo, exec, nice, timeout, and builtin", async () => {
    const fixture = await _makeFixture();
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

    const refusedWrappers = [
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
    await _runSequentially(refusedWrappers, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const benignWrappers = [
      "builtin echo ok",
      "command -pv rm",
      "timeout -vk 5 10 echo ok",
      "nice --adjustment 10 echo ok",
      "exec -ca myname echo ok",
    ];
    await _runSequentially(benignWrappers, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("evaluates shell redirects under shell cwd rather than env/sudo/git wrapper context", async () => {
    const fixture = await _makeFixture();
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

    const refusedRedirects = [
      `cd '${fixture.birdHome}' && env -C '${fixture.cwd}' echo x > pwned.txt`,
      `cd '${fixture.birdHome}' && sudo -D '${fixture.cwd}' echo x > pwned.txt`,
    ];
    await _runSequentially(refusedRedirects, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const allowedRedirects = [
      `env -C '${fixture.outsideDir}' echo hi > local.txt`,
      "GIT_DIR=/nonexistent/git echo hi > local.txt",
    ];
    await _runSequentially(allowedRedirects, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected allow for ${command}`).toBe(false);
    });
    expect(confirm).not.toHaveBeenCalled();

    const outsideShellRedirect = await authorize({
      workspace,
      event: createBashEvent(
        `cd '${fixture.outsideDir}' && env -C '${fixture.cwd}' echo x > outside.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(outsideShellRedirect.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain(
      join(fixture.outsideDir, "outside.txt"),
    );

    confirm.mockClear();
    const mixedCmdAndRedirect = await authorize({
      workspace,
      event: createBashEvent(
        `env -C '${fixture.outsideDir}' touch ext.txt > local.txt`,
      ),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(mixedCmdAndRedirect.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[1] ?? "")).toContain(
      join(fixture.outsideDir, "ext.txt"),
    );
  });

  it("confirms git -C . reset --hard instead of refusing workspace root", async () => {
    const fixture = await _makeFixture();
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

    const decision = await authorize({
      workspace,
      event: createBashEvent("git -C . reset --hard"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[0] ?? "")).toContain(
      "git reset --hard",
    );
  });

  it("refuses destructive rm -rf before consent when a descendant directory is unreadable", async () => {
    const fixture = await _makeFixture();
    const lockedDir = join(fixture.cwd, "tree", "sub", "locked");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, ".env"), "SECRET=1\n", "utf8");
    await chmod(lockedDir, 0o000);
    chmodTargets.push({ targetPath: lockedDir, mode: 0o700 });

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

    const decision = await authorize({
      workspace,
      event: createBashEvent("rm -rf tree"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("returns distinct complete, protected, and indeterminate outcomes from findProtectedDescendant", async () => {
    const fixture = await _makeFixture();
    const exactDir = join(fixture.cwd, "exact");
    await mkdir(exactDir, { recursive: true });
    await writeFile(join(exactDir, "a.txt"), "a\n", "utf8");
    await writeFile(join(exactDir, "b.txt"), "b\n", "utf8");
    expect(await findProtectedDescendant(exactDir, false, 2)).toEqual({
      status: "complete",
    });

    await writeFile(join(exactDir, "c.txt"), "c\n", "utf8");
    expect(await findProtectedDescendant(exactDir, false, 2)).toMatchObject({
      status: "indeterminate",
    });

    const queuedSubDir = join(fixture.cwd, "queued-parent");
    await mkdir(join(queuedSubDir, "child"), { recursive: true });
    await writeFile(join(queuedSubDir, "child", ".env"), "S=1\n", "utf8");
    expect(await findProtectedDescendant(queuedSubDir, false, 1)).toMatchObject(
      {
        status: "indeterminate",
      },
    );
    expect(await findProtectedDescendant(queuedSubDir, false, 10)).toEqual({
      status: "protected",
      protectedName: ".env",
    });
  });

  it("propagates invalid UTF-8 byte entries from findProtectedDescendant as indeterminate", async () => {
    const fixture = await _makeFixture();
    const scanDir = join(fixture.cwd, "byte-scan");
    await mkdir(scanDir, { recursive: true });
    let observedBufferEncoding = false;
    const scanWithEntries = (
      entries: ReadonlyArray<{ name: Buffer; isDir: boolean }>,
    ) => {
      return findProtectedDescendant(
        scanDir,
        false,
        10,
        _createFakeDescendantIo(entries, () => {
          observedBufferEncoding = true;
        }),
      );
    };

    const invalidByte = await scanWithEntries([
      { name: Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74]), isDir: false },
    ]);
    expect(observedBufferEncoding).toBe(true);
    expect(invalidByte).toMatchObject({ status: "indeterminate" });
    if (invalidByte.status === "indeterminate") {
      expect(invalidByte.reason).toMatch(/utf-8/i);
    }

    const truncatedDir = await scanWithEntries([
      { name: Buffer.from([0xe2, 0x82]), isDir: true },
    ]);
    expect(truncatedDir).toMatchObject({ status: "indeterminate" });

    const bomPrefixed = await scanWithEntries([
      {
        name: Buffer.from([0xef, 0xbb, 0xbf, 0x2e, 0x65, 0x6e, 0x76]),
        isDir: false,
      },
    ]);
    expect(bomPrefixed).toEqual({ status: "complete" });
  });

  it("refuses destructive rm -rf before consent when descendant scan exhausts the 10,000-entry budget", async () => {
    const fixture = await _makeFixture();
    const hugeDir = join(fixture.cwd, "huge");
    await _populateEmptyFiles(hugeDir, 10_050);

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

    const decision = await authorize({
      workspace,
      event: createBashEvent("rm -rf huge"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  }, 30_000);

  it("refuses mutations inside a nested bare repository under a plain project", async () => {
    const fixture = await _makeFixture();
    const nestedBare = join(fixture.cwd, "nested-bare");
    const wrappedBare = join(fixture.cwd, "wrapper", "inner-bare");
    await mkdir(nestedBare, { recursive: true });
    await mkdir(wrappedBare, { recursive: true });
    await runTestGit(nestedBare, ["init", "--bare"]);
    await runTestGit(wrappedBare, ["init", "--bare"]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    expect(workspace.git.status).toBe("none");
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    const refusedWrites = [
      join(nestedBare, "HEAD"),
      join(nestedBare, "refs", "heads", "main"),
      join(nestedBare, "newsub", "file.txt"),
    ];
    await _runSequentially(refusedWrites, async (targetPath) => {
      const decision = await authorize({
        workspace,
        event: createWriteEvent(targetPath),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${targetPath}`).toBe(true);
    });

    const refusedShell = ["rm -rf nested-bare", "rm -rf wrapper"];
    await _runSequentially(refusedShell, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();

    const ordinaryWrite = await authorize({
      workspace,
      event: createWriteEvent("ordinary.txt"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(ordinaryWrite.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses external bare repository mutations when Git inspection fails", async () => {
    const fixture = await _makeFixture();
    const brokenBare = join(fixture.outsideDir, "bare-unreadable-cfg");
    const healthyBare = join(fixture.outsideDir, "bare-healthy");
    await mkdir(brokenBare, { recursive: true });
    await mkdir(healthyBare, { recursive: true });
    await runTestGit(brokenBare, ["init", "--bare"]);
    await runTestGit(healthyBare, ["init", "--bare"]);
    const configPath = join(brokenBare, "config");
    await chmod(configPath, 0o000);
    chmodTargets.push({ targetPath: configPath, mode: 0o644 });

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

    const brokenDecision = await authorize({
      workspace,
      event: createWriteEvent(join(brokenBare, "HEAD")),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(brokenDecision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const previousPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      const noGitDecision = await authorize({
        workspace,
        event: createWriteEvent(join(healthyBare, "HEAD")),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(noGitDecision.block).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      process.env["PATH"] = previousPath;
    }
  });

  it("treats marker-positive bare repos with locked store dirs as indeterminate while keeping plain dirs fast", async () => {
    const fixture = await _makeFixture();
    const plainDir = join(fixture.cwd, "plain");
    const lockedObjectsBare = join(fixture.outsideDir, "bare-locked-objects");
    const lockedRefsBare = join(fixture.outsideDir, "bare-locked-refs");
    const colonWorktree = join(fixture.root, "wt:colon");
    const nestedInColonWt = join(colonWorktree, "nested-bare");
    await Promise.all([
      mkdir(plainDir, { recursive: true }),
      initTestGitRepo(colonWorktree),
      _initLockedBareRepo(lockedObjectsBare, "objects", 0o600),
      _initLockedBareRepo(lockedRefsBare, "refs", 0o000),
    ]);
    await _initLockedBareRepo(nestedInColonWt, "objects", 0o000);

    const previousPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      expect(await inspectGitAdminRoot(plainDir)).toEqual({
        status: "outside",
      });
    } finally {
      process.env["PATH"] = previousPath;
    }

    expect(await inspectGitAdminRoot(lockedObjectsBare)).toMatchObject({
      status: "indeterminate",
    });
    expect(await inspectGitAdminRoot(lockedRefsBare)).toMatchObject({
      status: "indeterminate",
    });
    expect(await inspectGitAdminRoot(nestedInColonWt)).toMatchObject({
      status: "indeterminate",
    });
  });

  it("refuses safety mutations and rm -rf when a bare repo store dir fails search access", async () => {
    const fixture = await _makeFixture();
    const nestedBare = join(fixture.cwd, "wrapper", "bare-no-search");
    const externalBare = join(fixture.outsideDir, "ext-bare-no-search");
    await Promise.all([
      _initLockedBareRepo(nestedBare, "objects", 0o600, true),
      _initLockedBareRepo(externalBare, "objects", 0o600, true),
    ]);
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
    const blockedEvents = [
      createWriteEvent(join(nestedBare, "HEAD")),
      createWriteEvent(join(externalBare, "HEAD")),
      createBashEvent("rm -rf wrapper"),
    ];
    await _runSequentially(blockedEvents, async (event) => {
      const decision = await authorize({
        workspace,
        event,
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("classifies git push --mirror as destructive and denies in headless mode", async () => {
    const parsedWithRemote = parseShellActions("git push --mirror origin");
    expect(parsedWithRemote).toHaveLength(1);
    expect(parsedWithRemote[0]).toMatchObject({
      kind: "git-force-push",
      destructive: true,
      alwaysConfirm: true,
    });

    const parsedDefault = parseShellActions("git push --mirror");
    expect(parsedDefault).toHaveLength(1);
    expect(parsedDefault[0]).toMatchObject({
      kind: "git-force-push",
      destructive: true,
      alwaysConfirm: true,
    });

    const fixture = await _makeFixture();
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
    const headlessDecision = await authorize({
      workspace,
      event: createBashEvent("git push --mirror origin"),
      ctx: headless.ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(headlessDecision.block).toBe(true);
    expect(headless.confirm).not.toHaveBeenCalled();

    const interactive = createFakeSafetyContext({
      cwd: fixture.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        return true;
      },
    });
    const interactiveDecision = await authorize({
      workspace,
      event: createBashEvent("git push --mirror origin"),
      ctx: interactive.ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(interactiveDecision.block).toBe(false);
    expect(interactive.confirm).toHaveBeenCalledTimes(1);
  });

  it("displays effective worktree root for nested git reset --hard and denies outside worktrees", async () => {
    const fixture = await _makeFixture();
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
      event: createBashEvent("git reset --hard"),
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(decision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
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
    const plainReset = await authorize({
      workspace: plainWorkspace,
      event: createBashEvent("git reset --hard"),
      ctx: plainCtx.ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
    });
    expect(plainReset.block).toBe(true);
    expect(plainCtx.confirm).not.toHaveBeenCalled();
  });

  it("preserves trailing spaces in git reset --hard worktree roots", async () => {
    const fixture = await _makeFixture();
    const siblingDir = join(fixture.root, "spaced-repo");
    const spacedRepoDir = join(fixture.root, "spaced-repo ");
    const onlySpacedBase = join(fixture.root, "only-spaced");
    const onlySpacedRepo = `${onlySpacedBase} `;
    const nestedSub = join(spacedRepoDir, "packages", "app");
    await Promise.all([
      mkdir(siblingDir, { recursive: true }),
      initTestGitRepo(spacedRepoDir),
      initTestGitRepo(onlySpacedRepo),
    ]);
    await mkdir(nestedSub, { recursive: true });

    expect(await discoverGitWorktreeRoot(nestedSub)).toEqual({
      status: "worktree",
      topLevel: spacedRepoDir,
      gitDir: join(spacedRepoDir, ".git"),
    });
    const spaced = await _authorizeResetInDir(nestedSub, fixture.packageDir);
    expect(spaced.decision.block).toBe(false);
    expect(spaced.confirm).toHaveBeenCalledWith(
      "Magpie confirm: git reset --hard",
      `Allow git reset --hard on:\n${siblingDir}\\x20`,
      expect.any(Object),
    );
    const onlySpaced = await _authorizeResetInDir(
      onlySpacedRepo,
      fixture.packageDir,
    );
    expect(onlySpaced.decision.block).toBe(false);
    expect(onlySpaced.confirm).toHaveBeenCalledWith(
      "Magpie confirm: git reset --hard",
      `Allow git reset --hard on:\n${onlySpacedBase}\\x20`,
      expect.any(Object),
    );
  });

  it.skipIf(process.platform === "win32")(
    "preserves trailing carriage returns in git reset --hard worktree roots",
    async () => {
      const fixture = await _makeFixture();
      const siblingDir = join(fixture.root, "cr-repo");
      const crRepoDir = `${siblingDir}\r`;
      const onlyCrBase = join(fixture.root, "only-cr");
      const onlyCrRepo = `${onlyCrBase}\r`;
      const nestedSub = join(crRepoDir, "packages", "app");
      await Promise.all([
        mkdir(siblingDir, { recursive: true }),
        initTestGitRepo(crRepoDir),
        initTestGitRepo(onlyCrRepo),
      ]);
      await mkdir(nestedSub, { recursive: true });

      expect(await discoverGitWorktreeRoot(nestedSub)).toEqual({
        status: "worktree",
        topLevel: crRepoDir,
        gitDir: join(crRepoDir, ".git"),
      });
      expect(await discoverGitWorktreeRoot(onlyCrRepo)).toEqual({
        status: "worktree",
        topLevel: onlyCrRepo,
        gitDir: join(onlyCrRepo, ".git"),
      });
      const withSibling = await _authorizeResetInDir(
        nestedSub,
        fixture.packageDir,
      );
      expect(withSibling.decision.block).toBe(false);
      expect(withSibling.confirm).toHaveBeenCalledWith(
        "Magpie confirm: git reset --hard",
        `Allow git reset --hard on:\n${siblingDir}\\r`,
        expect.any(Object),
      );
      const withoutSibling = await _authorizeResetInDir(
        onlyCrRepo,
        fixture.packageDir,
      );
      expect(withoutSibling.decision.block).toBe(false);
      expect(withoutSibling.confirm).toHaveBeenCalledWith(
        "Magpie confirm: git reset --hard",
        `Allow git reset --hard on:\n${onlyCrBase}\\r`,
        expect.any(Object),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves trailing carriage returns on final git rev-parse output lines",
    async () => {
      const fixture = await _makeFixture();
      const bareSibling = join(fixture.root, "bare-cr.git");
      const bareCrDir = `${bareSibling}\r`;
      const onlyBareCrDir = `${join(fixture.root, "only-bare-cr.git")}\r`;
      await Promise.all([
        mkdir(bareSibling, { recursive: true }),
        mkdir(bareCrDir, { recursive: true }),
        mkdir(onlyBareCrDir, { recursive: true }),
      ]);
      await Promise.all([
        runTestGit(bareCrDir, ["init", "--bare"]),
        runTestGit(onlyBareCrDir, ["init", "--bare"]),
      ]);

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

  it("refuses git reset --hard when worktree root contains an embedded newline", async () => {
    const fixture = await _makeFixture();
    const newlineRepo = join(fixture.root, "nl\nrepo");
    await initTestGitRepo(newlineRepo);
    expect(await discoverGitWorktreeRoot(newlineRepo)).toMatchObject({
      status: "indeterminate",
    });
    const newline = await _authorizeResetInDir(newlineRepo, fixture.packageDir);
    expect(newline.decision.block).toBe(true);
    expect(newline.confirm).not.toHaveBeenCalled();
  });

  it("selects positional git push repo over --repo in parser rules", () => {
    expect(parseShellActions("git push --repo=upstream +main")).toEqual([]);
    expect(parseShellActions("git push --force --repo=upstream +main")).toEqual(
      [
        expect.objectContaining({
          kind: "git-force-push",
          label: "git force push",
          target: "+main",
        }),
      ],
    );
    expect(parseShellActions("git push --repo=upstream origin +main")).toEqual([
      expect.objectContaining({
        kind: "git-force-push",
        label: "git force push",
        target: "origin +main",
      }),
    ]);
  });

  it("carries explicit --repo remote and refspec into exact git push confirmation prompts", async () => {
    const fixture = await _makeFixture();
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
    await _runSequentially(cases, async ([command, actionLabel, target]) => {
      confirm.mockClear();
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: _SIXTY_SECONDS_MS,
        isCurrent: _ALWAYS_CURRENT,
      });
      expect(decision.block, `expected confirm allow for ${command}`).toBe(
        false,
      );
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm).toHaveBeenCalledWith(
        `Magpie confirm: ${actionLabel}`,
        `Allow ${actionLabel} on:\n${target} (${repoDir})`,
        expect.any(Object),
      );
    });
  });

  it("denies ambiguous git push --repo option forms without prompting", async () => {
    const fixture = await _makeFixture();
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
    const ambiguousPushes = [
      "git push --force --repo",
      "git push --force --repo=",
      'git push --force --repo "$REMOTE"',
      'git push --force --repo="$REMOTE"',
    ];
    await _runSequentially(ambiguousPushes, async (command) => {
      const decision = await authorize({
        workspace,
        event: createBashEvent(command),
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(decision.block, `expected refuse for ${command}`).toBe(true);
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("renders distinct confirmation dialogs for literal backslash escapes vs actual control chars", () => {
    const pairs: Array<[string, string]> = [
      ["/tmp/outside/file\nname", "/tmp/outside/file\\nname"],
      ["/tmp/outside/file\x1bname", "/tmp/outside/file\\x1bname"],
      ["/tmp/outside/file\u202ename", "/tmp/outside/file\\u202ename"],
      ["/tmp/outside/file ", "/tmp/outside/file\\x20"],
    ];

    pairs.forEach(([controlTarget, literalTarget]) => {
      const controlPrompt = formatConfirmPrompt({
        action: "write outside workspace",
        target: controlTarget,
      });
      const literalPrompt = formatConfirmPrompt({
        action: "write outside workspace",
        target: literalTarget,
      });
      expect(controlPrompt.ok).toBe(true);
      expect(literalPrompt.ok).toBe(true);
      if (controlPrompt.ok && literalPrompt.ok) {
        expect(literalPrompt.message).not.toBe(controlPrompt.message);
      }
    });

    const overBoundBackslashes = formatConfirmPrompt({
      action: "write outside workspace",
      target: `/tmp/${"\\".repeat(200)}`,
    });
    expect(overBoundBackslashes.ok).toBe(false);
  });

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
      const actions = parseShellActions(command);
      expect(
        actions.map((action) => {
          return action.target;
        }),
        `targets for ${command}`,
      ).toEqual(expectedTargets);
    });

    const fixture = await _makeFixture();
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

    await _runSequentially(
      ["mkdir -Z .env", "mkdir --context .env"],
      async (command) => {
        const decision = await authorize({
          workspace,
          event: createBashEvent(command),
          ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
        });
        expect(decision.block, `expected refuse for ${command}`).toBe(true);
      },
    );
    expect(confirm).not.toHaveBeenCalled();
  });
});
