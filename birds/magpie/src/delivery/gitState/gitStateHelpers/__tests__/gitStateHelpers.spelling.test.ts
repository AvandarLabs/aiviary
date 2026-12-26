import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  runCheckpointGit,
} from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../../planning/workspace/workspaceHelpers.ts";
import { captureTreeState } from "../../../treeState/treeStateHelpers.ts";
import { readGitPins } from "../gitStateHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type SpellingProject = {
  cwd: string;
  git: (...args: string[]) => Promise<string>;
  /** Writes one file of the repository, with its folders. */
  write: (path: string, content: string) => Promise<void>;
  commitAll: () => Promise<void>;
  /** Renames each part of a folder path to the same part of another one. */
  renameFolder: (oldFolder: string, newFolder: string) => Promise<void>;
  /** Uses a folder of the repository as the workspace. */
  createScope: (folder: string) => Promise<WorkspaceScope>;
};

/** Creates a repository whose workspace is one of its folders. */
async function _createSpellingProject(): Promise<SpellingProject> {
  const { root, cwd } = await createPlanHarness({ git: true });
  const git = (...args: string[]): Promise<string> => {
    return runCheckpointGit({ repositoryDirectory: cwd, args });
  };
  return {
    cwd,
    git,
    write: async (path, content) => {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), content);
    },
    commitAll: async () => {
      await git("add", ".");
      await git("commit", "-m", "more files");
    },
    renameFolder: async (oldFolder, newFolder) => {
      const newParts = newFolder.split("/");
      for (const [index, oldPart] of oldFolder.split("/").entries()) {
        const parentPath = join(cwd, ...newParts.slice(0, index));
        await rename(
          join(parentPath, oldPart),
          join(parentPath, newParts[index] ?? oldPart),
        );
      }
    },
    createScope: (folder) => {
      return createPlanningScope({
        cwd: join(cwd, folder),
        home: join(root, "magpie-home"),
        create: false,
      });
    },
  };
}

describe("readGitPins with a workspace that Git spells differently", () => {
  it.for([
    ["renamed only in case", "Pack/App", "pack/app"],
    ["with a decomposed accent", "noe\u0308l", "noe\u0308l"],
  ] as const)(
    "names files like the scan in a folder %s",
    async ([_name, trackedFolder, folder], { skip }) => {
      const { git, write, commitAll, renameFolder, createScope } =
        await _createSpellingProject();
      const names = ["a.ts", "de\u0301/fe\u0301.ts", "hidden.ts"];
      for (const name of names) {
        await write(`${trackedFolder}/${name}`, "old\n");
      }
      await commitAll();
      await git(
        "update-index",
        "--assume-unchanged",
        `${trackedFolder}/hidden.ts`,
      );
      await renameFolder(trackedFolder, folder);
      for (const name of [...names, "new.ts"]) {
        await write(`${folder}/${name}`, "edited\n");
      }
      await write("notes.md", "outside\n");
      const scope = await createScope(folder);
      skip(trackedFolder !== folder && !scope.isCaseInsensitive);

      const { files } = await captureTreeState({ scope });
      const scannedPaths = files.map((file) => {
        return file.path;
      });

      expect(scannedPaths).toHaveLength(4);
      const depth = folder.split("/").length;
      expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([
        `${"../".repeat(depth)}notes.md`,
        ...scannedPaths,
      ]);
    },
  );

  it("calls the workspace itself `.`", async ({ skip }) => {
    const { cwd, write, commitAll, createScope } =
      await _createSpellingProject();
    await write("App", "a file\n");
    await commitAll();
    await rm(join(cwd, "App"));
    await write("app/new.ts", "new\n");
    const scope = await createScope("app");
    skip(!scope.isCaseInsensitive);

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([".", "new.ts"]);
  });

  it("keeps a path outside if only a link leads to the workspace", async () => {
    const { cwd, write, commitAll, createScope } =
      await _createSpellingProject();
    await write("old/app/a.ts", "a\n");
    await write("new/app/a.ts", "a\n");
    await commitAll();
    await rm(join(cwd, "old"), { recursive: true });
    await symlink("new", join(cwd, "old"));
    const scope = await createScope("new/app");

    expect((await readGitPins({ scope }))?.dirtyPaths).toEqual([
      "../../old",
      "../../old/app/a.ts",
    ]);
  });
});
