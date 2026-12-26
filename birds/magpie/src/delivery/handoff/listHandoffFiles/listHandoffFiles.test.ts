import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createBuild } from "../../__tests__/buildRecordTestHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import type { HandoffFiles } from "../handoff.types.ts";
import { listIgnoredPaths } from "../../gitState/ignoredPathHelpers/ignoredPathHelpers.ts";
import { listHandoffFiles } from "./listHandoffFiles.ts";
import {
  createGitHarness,
  type GitHarness,
} from "../__tests__/handoffGitTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Writes a file of the repository, also in a new folder. */
async function _write(
  options: Readonly<{ harness: GitHarness; path: string; content: string }>,
): Promise<void> {
  const { harness, path, content } = options;
  const absolutePath = join(harness.cwd, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content);
}

/** Commits files, lets a build change some, and lists the result. */
async function _listAfter(
  options: Readonly<{
    harness: GitHarness;
    folder?: string;
    build: () => Promise<void>;
    /** Happens after the build has saved its files. */
    finish?: () => Promise<void>;
  }>,
): Promise<HandoffFiles> {
  const { harness, folder = ".", build, finish } = options;
  const scope = await harness.createScope(folder);
  const startGit = await harness.readPins(scope);
  const startTree = await captureTreeState({ scope });
  const startIgnoredPaths = await listIgnoredPaths(scope);
  await build();
  const savedTree = await captureTreeState({ scope, retained: startTree });
  await finish?.();
  return listHandoffFiles({
    scope,
    env: harness.env,
    build: createBuild({ startGit, startTree, startIgnoredPaths }),
    files: await captureTreeState({ scope, retained: savedTree }),
    pins: await harness.readPins(scope),
  });
}

describe("listHandoffFiles", () => {
  it("lists the build's changes since the last commit, and names left-out and mixed files", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "old.txt", content: "old\n" });
    await _write({ harness, path: "same.txt", content: "same\n" });
    await _write({ harness, path: "run.sh", content: "run\n" });
    await harness.git("add", ".");
    await harness.git("commit", "-m", "files");
    await _write({ harness, path: "same.txt", content: "edited by hand\n" });
    await _write({ harness, path: "draft.txt", content: "never committed\n" });
    await _write({ harness, path: "mixed.txt", content: "mine\n" });
    await _write({ harness, path: "notes.txt", content: "mine\n" });

    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({ harness, path: "new file.txt", content: "new\n" });
        await rm(join(harness.cwd, "old.txt"));
        await chmod(join(harness.cwd, "run.sh"), 0o755);
        // Both edits are lost, although the commit shows nothing of them.
        await _write({ harness, path: "same.txt", content: "same\n" });
        await rm(join(harness.cwd, "draft.txt"));
        await _write({
          harness,
          path: "mixed.txt",
          content: "mine and the build's\n",
        });
      },
    });
    expect(listed).toEqual({
      files: [
        { path: "mixed.txt", change: "added", sha256: expect.any(String) },
        { path: "new file.txt", change: "added", sha256: expect.any(String) },
        { path: "old.txt", change: "deleted" },
        { path: "run.sh", change: "changed", sha256: expect.any(String) },
      ],
      leftOutPaths: ["notes.txt"],
      mixedPaths: ["draft.txt", "mixed.txt", "same.txt"],
    });
  });

  it("keeps a file out that was ignored before the build", async () => {
    const harness = await createGitHarness();
    await _write({
      harness,
      path: ".gitignore",
      content: "local.json\nprivate/\n",
    });
    await harness.git("add", ".");
    await harness.git("commit", "-m", "rules");
    await _write({ harness, path: "config/local.json", content: "password\n" });
    await _write({ harness, path: "private/key.txt", content: "password\n" });
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({ harness, path: ".gitignore", content: "# nothing\n" });
        await _write({
          harness,
          path: "config/shared.json",
          content: "from the build\n",
        });
      },
    });
    expect(listed).toMatchObject({
      files: [{ path: ".gitignore" }, { path: "config/shared.json" }],
      leftOutPaths: ["config/local.json", "private/key.txt"],
    });
  });

  it("follows the person's ignore rules, and names an ignored result", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "before.log", content: "noise\n" });
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({
          harness,
          path: "made.log",
          content: "from the build\n",
        });
        await _write({
          harness,
          path: "made.txt",
          content: "from the build\n",
        });
      },
    });
    expect(listed.files).toMatchObject([{ path: "made.txt" }]);
    expect(listed.leftOutPaths).toEqual(["made.log"]);
  });

  it("names every file of the build that Git came to ignore", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "draft.txt", content: "mine\n" });
    await _write({ harness, path: "notes.txt", content: "mine\n" });
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({
          harness,
          path: "draft.txt",
          content: "mine and the build's\n",
        });
        await _write({
          harness,
          path: "reports/junit.xml",
          content: "from the build\n",
        });
      },
      finish: async () => {
        const rules = "draft.txt\nnotes.txt\nreports/\n";
        await _write({ harness, path: ".gitignore", content: rules });
      },
    });
    expect(listed).toMatchObject({
      files: [{ path: ".gitignore" }],
      leftOutPaths: ["draft.txt", "notes.txt", "reports/junit.xml"],
      mixedPaths: ["draft.txt"],
    });
  });

  it("names a person's file that changed after Git came to ignore it", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "data/cases.json", content: "mine\n" });
    await _write({ harness, path: "data/gone.json", content: "mine\n" });
    const listed = await _listAfter({
      harness,
      build: () => {
        return _write({ harness, path: ".gitignore", content: "data/\n" });
      },
      finish: async () => {
        // No scan reads these files any more, so nothing else shows this.
        await _write({
          harness,
          path: "data/cases.json",
          content: "from the build\n",
        });
        await rm(join(harness.cwd, "data/gone.json"));
      },
    });
    expect(listed.files).toMatchObject([{ path: ".gitignore" }]);
    expect(listed.leftOutPaths).toEqual(["data/cases.json"]);
  });

  it("does not take converted line endings for a change", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "crlf.txt", content: "a\n" });
    await harness.git("add", ".");
    await harness.git("commit", "-m", "lines");
    await writeFile(
      harness.env["GIT_CONFIG_GLOBAL"] ?? "",
      "[core]\n\tautocrlf = true\n",
    );
    await _write({ harness, path: "crlf.txt", content: "a\r\n" });
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({
          harness,
          path: "made.txt",
          content: "from the build\n",
        });
        await _write({ harness, path: "README.md", content: "initial\r\n" });
      },
    });
    expect(listed.files).toMatchObject([{ path: "made.txt" }]);
    expect(listed.leftOutPaths).toEqual([]);
  });

  it("leaves out a staged edit that the build took back", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "README.md", content: "staged\n" });
    await harness.git("add", ".");
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({ harness, path: "README.md", content: "initial\n" });
        await _write({
          harness,
          path: "made.txt",
          content: "from the build\n",
        });
      },
    });
    expect(listed.files).toMatchObject([{ path: "made.txt" }]);
    expect(listed.leftOutPaths).toEqual(["README.md"]);
    expect(listed.mixedPaths).toEqual(["README.md"]);
  });

  it("names a link that the build made, which no scan covers", async () => {
    const harness = await createGitHarness();
    const listed = await _listAfter({
      harness,
      build: async () => {
        await _write({
          harness,
          path: "made.txt",
          content: "from the build\n",
        });
        await symlink("made.txt", join(harness.cwd, "link"));
      },
    });
    expect(listed.leftOutPaths).toEqual(["link"]);
  });

  it("lists paths relative to a workspace below the repository", async () => {
    const harness = await createGitHarness();
    await _write({ harness, path: "app/main.ts", content: "old\n" });
    await harness.git("add", ".");
    await harness.git("commit", "-m", "app");
    await _write({ harness, path: "outside.txt", content: "mine\n" });
    const listed = await _listAfter({
      harness,
      folder: "app",
      build: () => {
        return _write({ harness, path: "app/main.ts", content: "new\n" });
      },
    });
    expect(listed).toMatchObject({
      files: [{ path: "main.ts", change: "changed" }],
      leftOutPaths: ["../outside.txt"],
    });
  });
});
