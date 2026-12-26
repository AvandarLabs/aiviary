import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createGitHarness,
  type GitHarness,
} from "../../handoff/__tests__/handoffGitTestHelpers.ts";
import {
  createIgnoredPathChecker,
  foldIgnoredPaths,
  listIgnoredPaths,
} from "../ignoredPathHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Writes files by their path in the repository. */
async function _writeAll(
  options: Readonly<{
    harness: GitHarness;
    files: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const { harness, files } = options;
  for (const [path, content] of Object.entries(files)) {
    const absolutePath = join(harness.cwd, path);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }
}

describe("listIgnoredPaths", () => {
  it("names ignored folders once, and single files on their own", async () => {
    const harness = await createGitHarness();
    await _writeAll({
      harness,
      files: {
        ".gitignore": "node_modules/\n*.key\n",
        "node_modules/a/index.js": "a\n",
        "app/my own.key": "secret\n",
        "app/main.ts": "main\n",
        "root.key": "secret\n",
        // Only the person's own rules hide it, so a scan sees it.
        "seen.log": "noise\n",
      },
    });
    expect(await listIgnoredPaths({ scope: harness.scope })).toEqual([
      "app/my own.key",
      "node_modules",
      "root.key",
    ]);
    expect(
      await listIgnoredPaths({ scope: await harness.createScope("app") }),
    ).toEqual(["my own.key"]);
  });

  it("knows a workspace inside an ignored folder", async () => {
    const harness = await createGitHarness();
    await _writeAll({
      harness,
      files: {
        ".gitignore": "sandbox/\n",
        "sandbox/app/main.ts": "main\n",
      },
    });
    const scope = await harness.createScope("sandbox/app");
    const paths = await listIgnoredPaths({ scope });
    expect(createIgnoredPathChecker(paths)("main.ts")).toBe(true);
  });
});

describe("createIgnoredPathChecker", () => {
  it("covers an ignored file, and everything in an ignored folder", () => {
    const wasIgnored = createIgnoredPathChecker(["build", "a/local.json"]);
    expect(
      ["build/x/y.js", "a/local.json", "a/other.json", "builder.ts"].map(
        wasIgnored,
      ),
    ).toEqual([true, true, false, false]);
  });
});

describe("foldIgnoredPaths", () => {
  it("names the folders if there are too many files", () => {
    const paths = ["a/1.pyc", "a/2.pyc", "b/c/3.pyc", "root.pyc"];
    expect(foldIgnoredPaths({ paths, maxPaths: 4 })).toEqual(paths);
    expect(foldIgnoredPaths({ paths, maxPaths: 3 })).toEqual([
      "a",
      "b/c",
      "root.pyc",
    ]);
  });
});
