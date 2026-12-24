import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { createWorkspaceBuild } from "../../__tests__/deliveryTestHelpers.ts";
import type { GitPins } from "../../records/delivery.types.ts";
import { GIT_PINS_SCHEMA } from "../../records/deliverySchemas.ts";
import { createBuild, readBuild } from "../../store/storeHelpers.ts";
import { readGitPins } from "../gitStateHelpers.ts";
import { writeFakeGit } from "./fakeGitTestHelpers.ts";

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupCheckpointTestFixtures();
});

type GitProject = {
  root: string;
  cwd: string;
  scope: WorkspaceScope;
  git: (...args: string[]) => Promise<string>;
};

/** Creates a repository with one commit, which holds `src/date.ts`. */
async function _createGitProject(): Promise<GitProject> {
  const { root, cwd, scope } = await createPlanHarness({ git: true });
  const git = (...args: string[]): Promise<string> => {
    return runCheckpointGit({ repositoryDirectory: cwd, args });
  };
  return { root, cwd, scope, git };
}

/** Captures a folder inside a repository as the workspace of a build. */
function _createSubfolderScope(
  options: Readonly<{ root: string; directory: string }>,
): Promise<WorkspaceScope> {
  return createPlanningScope({
    cwd: options.directory,
    home: join(options.root, "magpie-home"),
    create: false,
  });
}

/** Saves a new build with `pins` and returns the pins of the saved build. */
async function _saveAndReadPins(
  options: Readonly<{ scope: WorkspaceScope; pins: GitPins | undefined }>,
): Promise<GitPins | undefined> {
  const { scope, pins } = options;
  const build = createWorkspaceBuild({ scope, overrides: { startGit: pins } });
  await createBuild({ scope, build });
  const { record } = await readBuild({ scope, buildId: build.buildId });
  return record.startGit;
}

describe("readGitPins", () => {
  it("reads the branch, commit and index of a clean repository", async () => {
    const { scope, git } = await _createGitProject();
    await git("branch", "-M", "feat/dates");

    const pins = await readGitPins({ scope });

    expect(pins).toStrictEqual({
      branch: "feat/dates",
      head: await git("rev-parse", "HEAD"),
      indexSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      dirtyPaths: [],
    });
  });

  it("returns nothing for a plain folder", async () => {
    const { cwd, scope } = await createPlanHarness();
    expect(await readGitPins({ scope })).toBeUndefined();

    await initCheckpointGitRepo(cwd);
    await expect(readGitPins({ scope })).rejects.toThrow(
      "Plain workspace scope changed into or under a Git repo.",
    );
  });

  it("refuses a repository that could not be inspected", async () => {
    const { scope } = await createPlanHarness();
    const brokenScope: WorkspaceScope = {
      ...scope,
      git: { status: "error", reason: "Git repository inspection failed." },
    };
    await expect(readGitPins({ scope: brokenScope })).rejects.toThrow(
      "Git repository inspection failed.",
    );
  });

  it("has no branch while detached", async () => {
    const { scope, git } = await _createGitProject();
    await git("checkout", "--detach");

    const pins = await readGitPins({ scope });

    expect(pins).not.toHaveProperty("branch");
    expect(pins?.head).toBe(await git("rev-parse", "HEAD"));
  });

  it("has no commit before the first one", async () => {
    const { root, cwd } = await createCheckpointTempFixture();
    await runCheckpointGit({
      repositoryDirectory: cwd,
      args: ["init", "-b", "main"],
    });
    const scope = await createPlanningScope({
      cwd,
      home: join(root, "magpie-home"),
      create: true,
    });

    const pins = await readGitPins({ scope });

    expect(pins).not.toHaveProperty("head");
    expect(pins).toMatchObject({ branch: "main", dirtyPaths: [] });
  });

  it("lists every kind of uncommitted file once, in order", async () => {
    const { cwd, scope, git } = await _createGitProject();
    const names = ["deleted", "edited", "renamed", "unstaged", "untracked-now"];
    await Promise.all(
      names.map((name) => {
        return writeFile(join(cwd, `${name}.txt`), `content of ${name}\n`);
      }),
    );
    await writeFile(join(cwd, ".gitignore"), "*.log\n");
    await git("add", ".");
    await git("commit", "-m", "more files");
    await rm(join(cwd, "deleted.txt"));
    await writeFile(join(cwd, "edited.txt"), "edited\n");
    await git("mv", "renamed.txt", "moved.txt");
    await writeFile(join(cwd, "unstaged.txt"), "staged\n");
    await git("add", "unstaged.txt");
    await writeFile(join(cwd, "unstaged.txt"), "and edited again\n");
    await git("rm", "--cached", "untracked-now.txt");
    await mkdir(join(cwd, "new folder"));
    const oddNames = [
      "__proto__",
      "# stash 1",
      "new folder/a b.txt",
      "line\nbreak",
      "é.txt",
    ];
    await Promise.all(
      [...oddNames, "ignored.log"].map((name) => {
        return writeFile(join(cwd, name), "new\n");
      }),
    );

    const pins = await readGitPins({ scope });

    expect(pins?.dirtyPaths).toEqual([
      "# stash 1",
      "__proto__",
      "deleted.txt",
      "edited.txt",
      "line\nbreak",
      "moved.txt",
      "new folder/a b.txt",
      "renamed.txt",
      "unstaged.txt",
      "untracked-now.txt",
      "é.txt",
    ]);
    expect(GIT_PINS_SCHEMA.parse(pins)).toEqual(pins);
  });

  it("lists a merge conflict", async () => {
    const { cwd, scope, git } = await _createGitProject();
    const datePath = join(cwd, "src", "date.ts");
    await git("checkout", "-b", "other");
    await writeFile(datePath, "return 1\n");
    await git("commit", "-am", "one");
    await git("checkout", "-");
    await writeFile(datePath, "return 2\n");
    await git("commit", "-am", "two");
    await expect(git("merge", "other")).rejects.toThrow();

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual(["src/date.ts"]);
  });

  it("names an untracked repository without a trailing slash", async () => {
    const { cwd, scope } = await _createGitProject();
    const nestedPath = join(cwd, "vendor", "lib");
    await mkdir(nestedPath, { recursive: true });
    await initCheckpointGitRepo(nestedPath);

    const pins = await readGitPins({ scope });

    expect(pins?.dirtyPaths).toEqual(["vendor/lib"]);
    expect(GIT_PINS_SCHEMA.parse(pins)).toEqual(pins);
  });

  it("ignores the stash line that a repository can ask status for", async () => {
    const { cwd, scope, git } = await _createGitProject();
    await git("config", "status.showStash", "true");
    await writeFile(join(cwd, "src", "date.ts"), "return 1\n");
    await git("stash");

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([]);
  });

  it("covers the whole repository when the workspace is a subfolder", async () => {
    const { root, cwd, git } = await _createGitProject();
    const packageDirectory = join(cwd, "packages", "app");
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(packageDirectory, "a.ts"), "a\n");
    await writeFile(join(cwd, "notes.md"), "notes\n");
    await git("add", ".");
    await git("commit", "-m", "app");
    const scope = await _createSubfolderScope({
      root,
      directory: packageDirectory,
    });
    await writeFile(join(packageDirectory, "a.ts"), "b\n");
    await writeFile(join(cwd, "notes.md"), "more\n");
    await writeFile(join(cwd, "packages", "new.ts"), "new\n");
    const before = await readGitPins({ scope });

    expect(before?.dirtyPaths).toEqual(["../../notes.md", "../new.ts", "a.ts"]);
    expect(GIT_PINS_SCHEMA.parse(before)).toEqual(before);

    await git("add", "notes.md");
    const after = await readGitPins({ scope });
    expect(after?.indexSha256).not.toBe(before?.indexSha256);
  });

  it("saves a build beside a file with a backslash in its name", async () => {
    const { root, cwd } = await _createGitProject();
    await writeFile(join(cwd, "odd\\name"), "new\n");
    const scope = await _createSubfolderScope({
      root,
      directory: join(cwd, "src"),
    });

    const pins = await readGitPins({ scope });

    expect(pins?.dirtyPaths).toEqual(["../odd\\name"]);
    expect(await _saveAndReadPins({ scope, pins })).toEqual(pins);
  });

  it.each([
    ["the workspace", "app", ["."]],
    ["a folder above it", "app/inner", [".."]],
  ])(
    "saves a build after %s replaced a tracked file",
    async (_name, workspacePath, replacedPaths) => {
      const { root, cwd, git } = await _createGitProject();
      await writeFile(join(cwd, "app"), "a file\n");
      await git("add", "app");
      await git("commit", "-m", "app");
      await rm(join(cwd, "app"));
      const directory = join(cwd, workspacePath);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "new.ts"), "new\n");
      const scope = await _createSubfolderScope({ root, directory });

      const pins = await readGitPins({ scope });

      expect(pins?.dirtyPaths).toEqual([...replacedPaths, "new.ts"]);
      expect(await _saveAndReadPins({ scope, pins })).toEqual(pins);
    },
  );

  it("keeps ambient Git settings away from every command", async () => {
    const { root, scope } = await _createGitProject();
    const logPath = join(root, "git.log");
    const gitEnv = await writeFakeGit({
      root,
      script: `printf '%s [%s] [%s]\\n' "$*" "$GIT_CONFIG_GLOBAL" "$GIT_INDEX_FILE" >> '${logPath}'`,
    });
    const expected = await readGitPins({ scope });
    vi.stubEnv("GIT_INDEX_FILE", join(root, "no-index"));
    vi.stubEnv("GIT_DIR", join(root, "no-repository"));

    expect(await readGitPins({ scope })).toEqual(expected);
    expect(
      await readGitPins({
        scope,
        gitEnv: { ...gitEnv, GIT_INDEX_FILE: join(root, "no-index") },
      }),
    ).toEqual(expected);

    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    ["ls-files", "status", "symbolic-ref", "rev-parse --verify"].forEach(
      (command) => {
        expect(
          lines.filter((line) => {
            return line.includes(` ${command} `);
          }),
        ).toHaveLength(1);
      },
    );
    lines.forEach((line) => {
      expect(line).toMatch(/^--no-optional-locks .* \[\/dev\/null\] \[\]$/);
    });
  });

  it.each([
    ["symbolic-ref", 'echo "fatal: broken" >&2; exit 1'],
    ["symbolic-ref", "exit 128"],
    ["rev-parse --verify", 'echo "fatal: broken" >&2; exit 1'],
    ["rev-parse --verify", "exit 128"],
  ])(
    "fails instead of guessing when `git %s` ends with: %s",
    async (command, failure) => {
      const { root, scope } = await _createGitProject();
      const gitEnv = await writeFakeGit({
        root,
        script: `case "$*" in *"${command}"*) ${failure};; esac`,
      });

      await expect(readGitPins({ scope, gitEnv })).rejects.toThrow(
        "Git could not read HEAD.",
      );
    },
  );

  it.runIf(process.getuid?.() !== 0)(
    "fails when Git cannot look into a folder",
    async () => {
      const { cwd, scope } = await _createGitProject();
      const closedPath = join(cwd, "closed");
      await mkdir(closedPath);
      await writeFile(join(closedPath, "new.ts"), "");
      trackChmodRestore({ targetPath: closedPath, mode: 0o755 });
      await chmod(closedPath, 0o000);

      await expect(readGitPins({ scope })).rejects.toThrow(
        "Git enumeration skipped an unreadable workspace directory or file.",
      );
    },
  );

  it("fails on a status line that it does not know", async () => {
    const { root, scope } = await _createGitProject();
    const gitEnv = await writeFakeGit({
      root,
      script: `case "$*" in *status*) printf '9 a.ts\\0'; exit 0;; esac`,
    });

    await expect(readGitPins({ scope, gitEnv })).rejects.toThrow(
      "Git status printed an unknown line.",
    );
  });
});
