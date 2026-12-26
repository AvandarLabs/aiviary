import {
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  runCheckpointGit,
  trackChmodRestore,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { readGitPins } from "../gitStateHelpers.ts";
import { writeFakeGit } from "./fakeGitTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type SubfolderProject = {
  root: string;
  repositoryDirectory: string;
  /** The `src` folder of the repository is the workspace. */
  scope: WorkspaceScope;
};

/** Creates a repository whose `src` folder is the workspace. */
async function _createSubfolderProject(): Promise<SubfolderProject> {
  const { root, cwd } = await createPlanHarness({ git: true });
  const scope = await createPlanningScope({
    cwd: join(cwd, "src"),
    home: join(root, "magpie-home"),
    create: false,
  });
  return { root, repositoryDirectory: cwd, scope };
}

/** Writes one file into a new folder. */
async function _writeFolder(folderPath: string): Promise<void> {
  await mkdir(folderPath, { recursive: true });
  await writeFile(join(folderPath, "a.db"), "rows\n");
}

/** Restricts a folder to `mode`, by default to nothing, until the test ends. */
async function _closeFolder(
  options: Readonly<{ folderPath: string; mode?: number }>,
): Promise<void> {
  const { folderPath, mode = 0o000 } = options;
  trackChmodRestore({ targetPath: folderPath, mode: 0o755 });
  await chmod(folderPath, mode);
}

/** Commits `attributes`, then edits `src/date.ts` without a new size. */
async function _editDateFileWithAttributes(
  options: Readonly<{ repositoryDirectory: string; attributes: string }>,
): Promise<void> {
  const { repositoryDirectory, attributes } = options;
  await writeFile(join(repositoryDirectory, ".gitattributes"), attributes);
  await runCheckpointGit({ repositoryDirectory, args: ["add", "."] });
  await runCheckpointGit({
    repositoryDirectory,
    args: ["commit", "-m", "attributes"],
  });
  const datePath = join(repositoryDirectory, "src", "date.ts");
  const content = await readFile(datePath, "utf8");
  await writeFile(datePath, content.replace(/^./, "#"));
}

/** Creates a matcher for the refusal that quotes Git's `reason`. */
function _createRefusalMatcher(
  options: Readonly<{ repositoryDirectory: string; reason: string }>,
): unknown {
  const { repositoryDirectory, reason } = options;
  return expect.objectContaining({
    message: `Git could not read everything in the repository ${repositoryDirectory}: ${reason}`,
    fix: "Magpie lists the uncommitted files of the whole repository, also outside the workspace. Make this path readable, or add it to .gitignore if Git does not track it.",
  });
}

describe("readGitPins with unreadable paths", () => {
  it.runIf(process.getuid?.() !== 0)(
    "names an unreadable folder outside the workspace until it is ignored",
    async () => {
      const { repositoryDirectory, scope } = await _createSubfolderProject();
      await _writeFolder(join(repositoryDirectory, "data"));
      await _closeFolder({ folderPath: join(repositoryDirectory, "data") });

      await expect(captureTreeState({ scope })).resolves.toBeDefined();
      await expect(readGitPins({ scope })).rejects.toEqual(
        _createRefusalMatcher({
          repositoryDirectory,
          reason: "could not open directory 'data/': Permission denied",
        }),
      );

      await writeFile(join(repositoryDirectory, ".gitignore"), "data/\n");
      expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([
        "../.gitignore",
      ]);
    },
  );

  it.runIf(process.getuid?.() !== 0)(
    "names an unreadable folder inside the workspace",
    async () => {
      const { repositoryDirectory, scope } = await _createSubfolderProject();
      await _writeFolder(join(scope.cwd, "closed"));
      await _closeFolder({ folderPath: join(scope.cwd, "closed") });

      await expect(readGitPins({ scope })).rejects.toEqual(
        _createRefusalMatcher({
          repositoryDirectory,
          reason: "could not open directory 'src/closed/': Permission denied",
        }),
      );
    },
  );

  it.runIf(process.getuid?.() !== 0).each([
    ["nobody can open", 0o000],
    ["can be listed but not entered", 0o600],
  ])("names a tracked file in a folder that %s", async (_name, mode) => {
    const { repositoryDirectory, scope } = await _createSubfolderProject();
    await _writeFolder(join(repositoryDirectory, "data"));
    await runCheckpointGit({ repositoryDirectory, args: ["add", "data"] });
    await _closeFolder({ folderPath: join(repositoryDirectory, "data"), mode });

    await expect(readGitPins({ scope })).rejects.toEqual(
      _createRefusalMatcher({
        repositoryDirectory,
        reason: "data/a.db: Permission denied",
      }),
    );
  });

  it.each([
    ["", ""],
    [" that Git ignores", "/data\n"],
  ])(
    "names a tracked file behind a link to itself%s",
    async (_name, gitignore) => {
      const { repositoryDirectory, scope } = await _createSubfolderProject();
      await _writeFolder(join(repositoryDirectory, "data"));
      await runCheckpointGit({ repositoryDirectory, args: ["add", "data"] });
      await rm(join(repositoryDirectory, "data"), { recursive: true });
      await symlink("data", join(repositoryDirectory, "data"));
      await writeFile(join(repositoryDirectory, ".gitignore"), gitignore);

      await expect(readGitPins({ scope })).rejects.toEqual(
        _createRefusalMatcher({
          repositoryDirectory,
          reason: "data/a.db: Too many levels of symbolic links",
        }),
      );
    },
  );

  it.each([
    "src/date.ts: Operation timed out",
    "src/date.ts: Resource deadlock avoided",
    "src/date.ts: Device not configured",
    "src/date.ts: File name too long",
    "loop/a.db: A message that Magpie does not know",
  ])("refuses a list from which Git left out %s", async (reason) => {
    const { root, repositoryDirectory, scope } =
      await _createSubfolderProject();
    await symlink("loop", join(repositoryDirectory, "loop"));
    const gitEnv = await writeFakeGit({
      root,
      script: `case "$*" in *status*) echo "${reason}" >&2; exit 0;; esac`,
    });

    await expect(readGitPins({ scope, gitEnv })).rejects.toEqual(
      _createRefusalMatcher({ repositoryDirectory, reason }),
    );
  });

  it("accepts a warning about a pattern in .gitattributes", async () => {
    const { repositoryDirectory, scope } = await _createSubfolderProject();
    await _editDateFileWithAttributes({
      repositoryDirectory,
      attributes: "!keep.ts text\n",
    });

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual(["date.ts"]);
  });

  it.each([
    ["prints a line", "echo 'src/date.ts: cleaned' >&2; cat"],
    ["prints a line number", "echo 'src/date.ts/1: cleaned' >&2; cat"],
    ["prints a long line", "printf '%0300d: cleaned\\n' 1 >&2; cat"],
    ["fails", "cat >/dev/null; exit 1"],
  ])("accepts a clean filter that %s", async (_name, command) => {
    const { repositoryDirectory, scope } = await _createSubfolderProject();
    await _editDateFileWithAttributes({
      repositoryDirectory,
      attributes: "*.ts filter=loud\n",
    });
    await runCheckpointGit({
      repositoryDirectory,
      args: ["config", "filter.loud.clean", command],
    });

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual(["date.ts"]);
  });

  it("does not name a path that every scan leaves out", async () => {
    const { root, repositoryDirectory, scope } =
      await _createSubfolderProject();
    const markerPath = join(root, "is-data-closed");
    const reason = "could not open directory 'data/': Too many open files";
    const gitEnv = await writeFakeGit({
      root,
      script: `case "$*" in *status*)
  echo "warning: could not open directory 'src/node_modules/': Permission denied" >&2
  if [ -e '${markerPath}' ]; then echo "warning: ${reason}" >&2; fi;;
esac`,
    });

    expect((await readGitPins({ scope, gitEnv }))?.dirtyPaths).toEqual([]);

    await writeFile(markerPath, "");
    await expect(readGitPins({ scope, gitEnv })).rejects.toEqual(
      _createRefusalMatcher({ repositoryDirectory, reason }),
    );
  });
});
