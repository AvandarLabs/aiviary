import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { readBuild } from "../../store/storeHelpers.ts";
import { diffTreeStates } from "../../treeState/treeStateHelpers.ts";
import {
  createRejectedFix,
  writeFiles,
  type RejectedFix,
} from "../../undo/__tests__/undoTestHelpers.ts";
import { MAX_REVIEW_DIFF_BYTES, createReviewDiff } from "../buildReviewDiff.ts";

const _BUILD_ID = "b".repeat(32);

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupCheckpointTestFixtures();
});

/** Builds the diff between a project's snapshot and its current files. */
async function _buildDiff(
  options: Readonly<{ project: Readonly<RejectedFix>; maxBytes?: number }>,
): ReturnType<typeof createReviewDiff> {
  const { project, maxBytes } = options;
  const { scope, pending } = project;
  return createReviewDiff({
    scope,
    buildId: _BUILD_ID,
    startGuardRunId: pending.guardRunId,
    changes: diffTreeStates(pending),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });
}

/** Requires that no copy is left and that the build can still be read. */
async function _expectNoCopies(project: Readonly<RejectedFix>): Promise<void> {
  const { scope } = project;
  const buildDirectory = join(scope.birdHome, "builds", _BUILD_ID);
  expect(await readdir(buildDirectory)).toEqual(["build.json"]);
  await readBuild({ scope, buildId: _BUILD_ID });
}

describe("buildReviewDiff", () => {
  it("shows every kind of change under the project's own paths", async () => {
    const project = await createRejectedFix();
    const diff = await _buildDiff({ project });

    expect(diff.leftOut).toEqual([]);
    expect(diff.includedPaths).toEqual([
      "lib/deep/added.ts",
      "src/date.ts",
      "src/new.ts",
      "src/old.ts",
      "src/run.sh",
    ]);
    expect(diff.text).toContain(`diff --git a/src/date.ts b/src/date.ts
--- a/src/date.ts
+++ b/src/date.ts
@@ -1 +1 @@
-return null
+return undefined
`);
    expect(diff.text).toContain(`diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1 @@
+new
`);
    expect(diff.text).toContain(`diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
--- a/src/old.ts
+++ /dev/null
@@ -1 +0,0 @@
-old
`);
    expect(diff.text).toMatch(
      /diff --git a\/src\/run\.sh b\/src\/run\.sh\nold mode 100644\nnew mode 100755\n$/,
    );
    expect(diff.text).not.toContain(project.root);
    await _expectNoCopies(project);
  });

  it("ignores the settings and attributes of the project and person", async () => {
    const project = await createRejectedFix({
      git: true,
      files: { ".gitattributes": "* binary\n" },
      applyFix: async (cwd) => {
        await writeFiles({
          cwd,
          files: { "src/date.ts": "\u001b[31mreturn 1\n" },
        });
        await writeFile(join(cwd, ".git/config"), "[diff]\nnoprefix = true\n");
      },
    });
    const diff = await _buildDiff({ project });
    expect(diff.includedPaths).toEqual(["src/date.ts"]);
    expect(diff.text).toContain("+++ b/src/date.ts\n@@ -1 +1 @@\n");
  });

  it("never shows a secret that Git ignores or Magpie protects", async () => {
    const project = await createRejectedFix({
      git: true,
      files: { ".gitignore": "*.key\n", ".env": "TOKEN=before\n" },
      applyFix: (cwd) => {
        return writeFiles({
          cwd,
          files: {
            "src/date.ts": "fixed\n",
            ".env": "TOKEN=after\n",
            "my.key": "TOKEN=key\n",
          },
        });
      },
    });
    const diff = await _buildDiff({ project });
    expect(diff.includedPaths).toEqual(["src/date.ts"]);
    expect(diff.text).not.toMatch(/TOKEN|\.env|my\.key/);
  });

  it("keeps whole files up to exactly the limit, then stops", async () => {
    const project = await createRejectedFix({
      files: { "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" },
      applyFix: (cwd) => {
        return writeFiles({
          cwd,
          files: {
            "a.ts": "ä\n",
            "b.ts": `${"é".repeat(400)}\n`,
            "c.ts": "ç\n",
          },
        });
      },
    });
    const all = await _buildDiff({ project });
    expect(all.includedPaths).toEqual(["a.ts", "b.ts", "c.ts"]);
    const numBytes = Buffer.byteLength(all.text);
    expect(await _buildDiff({ project, maxBytes: numBytes })).toEqual(all);

    const cut = await _buildDiff({ project, maxBytes: numBytes - 1 });
    expect(cut.includedPaths).toEqual(["a.ts", "b.ts"]);
    expect(all.text.startsWith(cut.text)).toBe(true);

    const small = await _buildDiff({ project, maxBytes: 300 });
    expect(small.includedPaths).toEqual(["a.ts"]);
    expect(small.leftOut).toEqual([
      { path: "b.ts", reason: expect.stringMatching(/no room/) },
      { path: "c.ts", reason: expect.stringMatching(/no room/) },
    ]);
    await _expectNoCopies(project);
  });

  it("limits the diff to 64 KiB", async () => {
    const project = await createRejectedFix({
      applyFix: (cwd) => {
        return writeFiles({
          cwd,
          files: {
            "src/date.ts": "fixed\n",
            "src/huge.ts": "x\n".repeat(200_000),
          },
        });
      },
    });
    const diff = await _buildDiff({ project });
    expect(MAX_REVIEW_DIFF_BYTES).toBe(65_536);
    expect(diff.includedPaths).toEqual(["src/date.ts"]);
    expect(diff.leftOut).toMatchObject([{ path: "src/huge.ts" }]);
  });

  it("lists binary files and text in another encoding", async () => {
    const project = await createRejectedFix({
      applyFix: async (cwd) => {
        await writeFile(join(cwd, "a.bin"), Buffer.from([0, 1, 2, 0]));
        await writeFile(join(cwd, "latin.txt"), Buffer.from([0x63, 0xe9, 10]));
        await writeFiles({ cwd, files: { "z.ts": "z\n", empty: "" } });
      },
    });
    const diff = await _buildDiff({ project });
    expect(diff.includedPaths).toEqual(["empty", "z.ts"]);
    expect(diff.leftOut).toEqual([
      { path: "a.bin", reason: expect.stringMatching(/binary/) },
      { path: "latin.txt", reason: expect.stringMatching(/binary/) },
    ]);
  });

  it("shows text whose hunk header Git has to shorten", async () => {
    const name = `function ${"é".repeat(100)}() {`;
    const lines = Array.from({ length: 9 }, (_unused, index) => {
      return `  line${index}`;
    }).join("\n");
    const project = await createRejectedFix({
      files: { "a.ts": `${name}\n${lines}\nold\n` },
      applyFix: (cwd) => {
        return writeFiles({
          cwd,
          files: { "a.ts": `${name}\n${lines}\nnew\n` },
        });
      },
    });
    const diff = await _buildDiff({ project });
    expect(diff.leftOut).toEqual([]);
    expect(diff.text).toMatch(/^@@ .* @@ function é+$/m);
  });

  it("lists every file if Git is not there", async () => {
    const project = await createRejectedFix();
    vi.stubEnv("PATH", join(project.root, "nothing"));
    const diff = await _buildDiff({ project });

    expect(diff).toMatchObject({ text: "", includedPaths: [] });
    expect(diff.leftOut).toHaveLength(5);
    expect(diff.leftOut[0]?.reason).toMatch(/Git/);
    await _expectNoCopies(project);
  });

  it("shows a name with a line break on one line", async () => {
    const project = await createRejectedFix({
      applyFix: (cwd) => {
        return writeFiles({ cwd, files: { "a\n+++ b/evil.ts": "text\n" } });
      },
    });
    const { text } = await _buildDiff({ project });
    expect(text).toContain("+++ b/a\\n+++ b/evil.ts\n");
    expect(text).not.toMatch(/^\+\+\+ b\/evil/m);
  });

  it("refuses a damaged snapshot", async () => {
    const project = await createRejectedFix();
    const filesDirectory = join(project.snapshotDirectory, "files");
    for (const name of await readdir(filesDirectory)) {
      const content = await readFile(join(filesDirectory, name), "utf8");
      await writeFile(join(filesDirectory, name), content.toUpperCase());
    }
    await expect(_buildDiff({ project })).rejects.toThrow(
      /src\/date\.ts.*damaged/,
    );
    await _expectNoCopies(project);
  });

  it("does not follow a link that replaced a changed file", async () => {
    const project = await createRejectedFix();
    const datePath = join(project.cwd, "src/date.ts");
    const secretPath = join(project.root, "secret.txt");
    await writeFile(secretPath, "SECRET\n");
    await rm(datePath);
    await symlink(secretPath, datePath);
    await expect(_buildDiff({ project })).rejects.toThrow(/src\/date\.ts/);
    await _expectNoCopies(project);
  });

  it("removes what a crash left behind", async () => {
    const project = await createRejectedFix();
    const { scope } = project;
    const folder = join(scope.birdHome, "builds", _BUILD_ID, "review-diff");
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, "after"), "old\n");
    await chmod(join(folder, "after"), 0o400);

    // The leftover folder does not close the build's record.
    await readBuild({ scope, buildId: _BUILD_ID });
    expect((await _buildDiff({ project })).includedPaths).toHaveLength(5);
    await _expectNoCopies(project);
  });
});
