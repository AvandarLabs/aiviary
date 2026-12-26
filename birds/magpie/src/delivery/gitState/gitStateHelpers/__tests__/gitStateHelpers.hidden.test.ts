import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanHarness } from "../../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../../planning/workspace/workspaceHelpers.ts";
import { readGitPins } from "../gitStateHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type HiddenProject = {
  root: string;
  cwd: string;
  git: (...args: string[]) => Promise<string>;
  /** Commits everything in the repository. */
  commitAll: () => Promise<void>;
  readDirtyPaths: () => Promise<string[] | undefined>;
};

/** Creates a repository with `private.txt` and a link to it. */
async function _createHiddenProject(): Promise<HiddenProject> {
  const { root, cwd, scope } = await createPlanHarness({ git: true });
  const git = (...args: string[]): Promise<string> => {
    return runCheckpointGit({ repositoryDirectory: cwd, args });
  };
  const commitAll = async (): Promise<void> => {
    await git("add", ".");
    await git("commit", "-m", "more files");
  };
  await writeFile(join(cwd, "private.txt"), "shared\n");
  await symlink("private.txt", join(cwd, "link"));
  await commitAll();
  return {
    root,
    cwd,
    git,
    commitAll,
    readDirtyPaths: async () => {
      return (await readGitPins({ scope }))?.dirtyPaths;
    },
  };
}

describe("readGitPins with files that Git is told to hide", () => {
  it.each([
    ["--assume-unchanged", ["--assume-unchanged"]],
    ["--skip-worktree", ["--skip-worktree"]],
    ["both flags", ["--assume-unchanged", "--skip-worktree"]],
  ])("lists an edited file with %s", async (_name, flags) => {
    const { cwd, git, readDirtyPaths } = await _createHiddenProject();
    for (const flag of flags) {
      await git("update-index", flag, "private.txt", "link", "src/date.ts");
    }
    expect(await readDirtyPaths()).toEqual([]);

    await writeFile(join(cwd, "private.txt"), "secret\n");
    expect(await git("status", "--porcelain")).toBe("");
    expect(await readDirtyPaths()).toEqual(["private.txt"]);

    await writeFile(join(cwd, "private.txt"), "shared\n");
    expect(await readDirtyPaths()).toEqual([]);
  });

  it("lists a hidden file outside the workspace", async () => {
    const { root, cwd, git } = await _createHiddenProject();
    await git("update-index", "--assume-unchanged", "private.txt");
    await writeFile(join(cwd, "private.txt"), "secret\n");
    const scope = await createPlanningScope({
      cwd: join(cwd, "src"),
      home: join(root, "magpie-home"),
      create: false,
    });

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([
      "../private.txt",
    ]);
  });

  it("lists a missing file unless a sparse checkout left it out", async () => {
    const { cwd, git, readDirtyPaths } = await _createHiddenProject();
    await git("sparse-checkout", "set", "--no-cone", "/*", "!/private.txt");
    await expect(readFile(join(cwd, "private.txt"))).rejects.toThrow("ENOENT");
    expect(await readDirtyPaths()).toEqual([]);

    await git("update-index", "--assume-unchanged", "src/date.ts");
    await rm(join(cwd, "src"), { recursive: true });
    expect(await readDirtyPaths()).toEqual(["src/date.ts"]);
  });

  it.each<[string, string, (path: string) => Promise<void>]>([
    [
      "a new mode",
      "private.txt",
      (path) => {
        return chmod(path, 0o755);
      },
    ],
    [
      "a link in place of a file",
      "private.txt",
      async (path) => {
        await rm(path);
        await symlink("src/date.ts", path);
      },
    ],
    [
      "a folder in place of a file",
      "private.txt",
      async (path) => {
        await rm(path);
        await mkdir(path);
      },
    ],
    [
      "a link to another file",
      "link",
      async (path) => {
        await rm(path);
        await symlink("src/date.ts", path);
      },
    ],
    [
      "a file in place of a link",
      "link",
      async (path) => {
        await rm(path);
        await writeFile(path, "private.txt");
      },
    ],
  ])("lists %s", async (_name, path, change) => {
    const { cwd, git, readDirtyPaths } = await _createHiddenProject();
    await git("update-index", "--assume-unchanged", path);

    await change(join(cwd, path));

    expect(await readDirtyPaths()).toEqual([path]);
  });

  it("ignores a new mode, but not a link, if the repository ignores modes", async () => {
    const { cwd, git, readDirtyPaths } = await _createHiddenProject();
    await git("config", "core.fileMode", "false");
    await git("update-index", "--assume-unchanged", "private.txt");
    const path = join(cwd, "private.txt");
    await chmod(path, 0o755);
    expect(await readDirtyPaths()).toEqual([]);

    await rename(path, join(cwd, ".git", "copy.txt"));
    await symlink(".git/copy.txt", path);
    expect(await readDirtyPaths()).toEqual(["private.txt"]);
  });

  it.each([
    ["committed with CRLF", "a\r\n", "i/crlf"],
    ["checked out with CRLF", "a\n", "i/lf"],
  ])(
    "accepts a file %s if Git converts line endings",
    async (_name, committedContent, indexLineEnding) => {
      const { cwd, git, commitAll, readDirtyPaths } =
        await _createHiddenProject();
      const path = join(cwd, "lines.txt");
      await writeFile(path, committedContent);
      await commitAll();
      await writeFile(join(cwd, ".gitattributes"), "* text=auto\n");
      await commitAll();
      await git("update-index", "--assume-unchanged", "lines.txt");
      await writeFile(path, "a\r\n");
      expect(await git("ls-files", "--eol", "lines.txt")).toMatch(
        new RegExp(`^${indexLineEnding} +w/crlf +attr/text=auto`),
      );
      expect(await readDirtyPaths()).toEqual([]);

      await writeFile(path, "b\r\n");
      expect(await readDirtyPaths()).toEqual(["lines.txt"]);
    },
  );

  it("accepts a file that its clean filter maps to the commit, and refuses a failing filter", async () => {
    const { cwd, git, commitAll, readDirtyPaths } =
      await _createHiddenProject();
    await git("config", "filter.upper.clean", "tr a-z A-Z");
    await writeFile(join(cwd, ".gitattributes"), "*.up filter=upper\n");
    await writeFile(join(cwd, "a.up"), "text\n");
    await commitAll();
    await git("update-index", "--assume-unchanged", "a.up");
    expect(await readDirtyPaths()).toEqual([]);

    await git("config", "filter.upper.clean", "exit 1");
    await git("config", "filter.upper.required", "true");
    await expect(readDirtyPaths()).rejects.toThrow(
      `Git could not compare the files in the repository ${cwd}: fatal: a.up: clean filter 'upper' failed`,
    );
  });

  it("lists every edited file of more than one batch of files with odd names", async () => {
    const { cwd, git, commitAll, readDirtyPaths } =
      await _createHiddenProject();
    const names = Array.from({ length: 101 }, (_, index) => {
      return `-odd\nname ${index}`;
    });
    const writeAll = (prefix: string): Promise<void[]> => {
      return Promise.all(
        names.map((name) => {
          return writeFile(join(cwd, name), `${prefix} ${name}`);
        }),
      );
    };
    await writeAll("shared");
    await commitAll();
    await git("update-index", "--assume-unchanged", "--", ...names);
    expect(await readDirtyPaths()).toEqual([]);

    await writeAll("secret");
    expect(await readDirtyPaths()).toEqual(names.toSorted());
  });

  it.runIf(process.getuid?.() !== 0)(
    "lists a file that nobody can read, and refuses a closed folder",
    async () => {
      const { cwd, git, readDirtyPaths } = await _createHiddenProject();
      await git("update-index", "--assume-unchanged", "private.txt");
      await git("update-index", "--assume-unchanged", "src/date.ts");
      const filePath = join(cwd, "private.txt");
      trackChmodRestore({ targetPath: filePath, mode: 0o644 });
      await chmod(filePath, 0o000);
      expect(await readDirtyPaths()).toEqual(["private.txt"]);

      const folderPath = join(cwd, "src");
      trackChmodRestore({ targetPath: folderPath, mode: 0o755 });
      await chmod(folderPath, 0o600);
      await expect(readDirtyPaths()).rejects.toMatchObject({
        message: `Git could not read everything in the repository ${cwd}: EACCES: permission denied, lstat '${folderPath}/date.ts'`,
        fix: expect.stringContaining("Make this path readable"),
      });
    },
  );

  it("lists a submodule with uncommitted work", async () => {
    const { cwd, git, commitAll, readDirtyPaths } =
      await _createHiddenProject();
    const submodulePath = join(cwd, "vendor");
    await mkdir(submodulePath);
    await initCheckpointGitRepo(submodulePath);
    await writeFile(
      join(cwd, ".gitmodules"),
      '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n\tignore = all\n',
    );
    await commitAll();
    expect(await readDirtyPaths()).toEqual([]);

    await writeFile(join(submodulePath, "new.txt"), "new\n");
    expect(await git("status", "--porcelain")).toBe("");
    expect(await readDirtyPaths()).toEqual(["vendor"]);

    await git("update-index", "--assume-unchanged", "vendor");
    expect(await readDirtyPaths()).toEqual(["vendor"]);

    await rm(submodulePath, { recursive: true });
    await mkdir(submodulePath);
    expect(await readDirtyPaths()).toEqual([]);
  });
});
