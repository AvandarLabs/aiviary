import {
  chmod,
  link,
  mkdir,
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
  makeSha256HexFromContent,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import { writeFakeGit } from "../../gitState/__tests__/fakeGitTestHelpers.ts";
import type { TreeFile, TreeState } from "../../records/delivery.types.ts";
import { TREE_STATE_SCHEMA } from "../../records/deliverySchemas.ts";
import { captureTreeState, diffTreeStates } from "../treeStateHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

const DATE_FILE: TreeFile = {
  path: "src/date.ts",
  mode: "0644",
  size: 12,
  sha256: makeSha256HexFromContent("return null\n"),
};

/** Creates a file entry for the given content. */
function _createTreeFile(
  options: Readonly<{ path: string; content: string; mode?: string }>,
): TreeFile {
  const { path, content, mode = "0644" } = options;
  return {
    path,
    mode,
    size: Buffer.byteLength(content),
    sha256: makeSha256HexFromContent(content),
  };
}

/** Changes a plain project and compares it with its first state. */
async function _captureAround(
  change: (cwd: string) => Promise<void>,
): Promise<{ scope: WorkspaceScope; before: TreeState; after: TreeState }> {
  const { cwd, scope } = await createPlanHarness();
  const before = await captureTreeState({ scope });
  await change(cwd);
  const after = await captureTreeState({ scope, retained: before });
  return { scope, before, after };
}

describe("captureTreeState", () => {
  it("lists every file sorted by path, including one named __proto__", async () => {
    const { cwd, scope } = await createPlanHarness();
    await writeFile(join(cwd, "__proto__"), "a\n");
    await writeFile(join(cwd, "Z.ts"), "");
    await writeFile(join(cwd, "é.ts"), "b\n");
    await writeFile(join(cwd, "run.sh"), "c\n");
    await chmod(join(cwd, "run.sh"), 0o755);

    const state = await captureTreeState({ scope });

    expect(state).toStrictEqual({
      files: [
        _createTreeFile({ path: "Z.ts", content: "" }),
        _createTreeFile({ path: "__proto__", content: "a\n" }),
        _createTreeFile({ path: "run.sh", content: "c\n", mode: "0755" }),
        DATE_FILE,
        _createTreeFile({ path: "é.ts", content: "b\n" }),
      ],
      absent: [],
    });
    expect(TREE_STATE_SCHEMA.parse(state)).toEqual(state);
  });

  it("keeps earlier paths as absent once they are deleted", async () => {
    const { cwd, scope } = await createPlanHarness();
    await writeFile(join(cwd, "b.ts"), "");
    const first = await captureTreeState({ scope });
    await rm(join(cwd, "src"), { recursive: true });
    await rm(join(cwd, "b.ts"));

    const second = await captureTreeState({ scope, retained: first });
    expect(second).toEqual({ files: [], absent: ["b.ts", "src/date.ts"] });
    expect(await captureTreeState({ scope, retained: second })).toEqual(second);

    await writeFile(join(cwd, "b.ts"), "back\n");
    expect(await captureTreeState({ scope, retained: second })).toEqual({
      files: [_createTreeFile({ path: "b.ts", content: "back\n" })],
      absent: ["src/date.ts"],
    });
  });

  it("lists a tracked file that is already deleted at the start", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    await rm(join(cwd, "README.md"));
    expect(await captureTreeState({ scope })).toEqual({
      files: [DATE_FILE],
      absent: ["README.md"],
    });
  });

  it("keeps seeing a file that Git ignores after the start", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    const notesPath = join(cwd, "notes.txt");
    await writeFile(notesPath, "one\n");
    const before = await captureTreeState({ scope });
    await writeFile(join(cwd, ".gitignore"), "*.txt\n");
    await writeFile(notesPath, "two\n");
    await writeFile(join(cwd, "other.txt"), "never seen\n");

    const after = await captureTreeState({ scope, retained: before });

    expect(diffTreeStates({ before, after })).toEqual([
      { path: ".gitignore", change: "added" },
      { path: "notes.txt", change: "changed" },
    ]);
  });

  it("lists a known file that Git ignores by now apart from the others", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    const notesPath = join(cwd, "notes.txt");
    await writeFile(notesPath, "one\n");
    const start = await captureTreeState({ scope });
    await writeFile(join(cwd, ".gitignore"), "*.txt\n");

    const ignored = await captureTreeState({ scope, retained: start });
    // A new process sees only what Git lists, so the files must be the same.
    expect(ignored).toEqual({
      ...(await captureTreeState({ scope })),
      ignored: [_createTreeFile({ path: "notes.txt", content: "one\n" })],
    });
    expect(TREE_STATE_SCHEMA.parse(ignored)).toEqual(ignored);

    await writeFile(notesPath, "two\n");
    const rewritten = await captureTreeState({ scope, retained: ignored });
    expect(diffTreeStates({ before: ignored, after: rewritten })).toEqual([]);

    await writeFile(join(cwd, ".gitignore"), "\n");
    const shown = await captureTreeState({ scope, retained: rewritten });
    expect(shown.ignored).toBeUndefined();
    expect(diffTreeStates({ before: rewritten, after: shown })).toEqual([
      { path: ".gitignore", change: "changed" },
      { path: "notes.txt", change: "added" },
    ]);
  });

  it.each<[string, (path: string) => Promise<void>]>([
    ["is gone", rm],
    [
      "became a symlink",
      async (path) => {
        await rm(path);
        await symlink("src/date.ts", path);
      },
    ],
  ])("forgets an ignored file that %s", async (_name, change) => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    await writeFile(join(cwd, "notes.txt"), "one\n");
    const start = await captureTreeState({ scope });
    await writeFile(join(cwd, ".gitignore"), "*.txt\n");
    const before = await captureTreeState({ scope, retained: start });
    await change(join(cwd, "notes.txt"));

    const after = await captureTreeState({ scope, retained: before });
    expect(after).toEqual(await captureTreeState({ scope }));
    expect(diffTreeStates({ before, after })).toEqual([]);
  });

  it("ignores a deleted file that comes back only for Git to ignore", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    await writeFile(join(cwd, "notes.txt"), "one\n");
    const start = await captureTreeState({ scope });
    await rm(join(cwd, "notes.txt"));
    await writeFile(join(cwd, ".gitignore"), "*.txt\n");
    const before = await captureTreeState({ scope, retained: start });
    await writeFile(join(cwd, "notes.txt"), "two\n");

    const after = await captureTreeState({ scope, retained: before });
    expect(diffTreeStates({ before: start, after: before })).toEqual([
      { path: ".gitignore", change: "added" },
      { path: "notes.txt", change: "deleted" },
    ]);
    expect(diffTreeStates({ before, after })).toEqual([]);
  });

  it("keeps listing a tracked file that matches an ignore rule", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    const start = await captureTreeState({ scope });
    await writeFile(join(cwd, ".gitignore"), "src/\n");
    const before = await captureTreeState({ scope, retained: start });
    await writeFile(join(cwd, "src", "date.ts"), "changed\n");

    const after = await captureTreeState({ scope, retained: before });
    expect(after.ignored).toBeUndefined();
    expect(diffTreeStates({ before, after })).toEqual([
      { path: "src/date.ts", change: "changed" },
    ]);
  });

  it.each<[string, (cwd: string) => Promise<void>]>([
    [
      "a symlink",
      async (cwd) => {
        await rename(join(cwd, "src", "date.ts"), join(cwd, "src", "real.ts"));
        await symlink("real.ts", join(cwd, "src", "date.ts"));
      },
    ],
    [
      "a second name of another file",
      async (cwd) => {
        await link(join(cwd, "src", "date.ts"), join(cwd, "..", "copy.ts"));
      },
    ],
    [
      "part of another repository",
      async (cwd) => {
        await initCheckpointGitRepo(join(cwd, "src"));
      },
    ],
  ])("refuses a known file that became %s", async (_name, change) => {
    await expect(_captureAround(change)).rejects.toThrow(
      "Cannot compare these files with their earlier versions: src/date.ts.",
    );
  });

  it("refuses a workspace that changed under the scan", async () => {
    const { root, cwd, home, scope } = await createPlanHarness();
    await initCheckpointGitRepo(cwd);
    await expect(captureTreeState({ scope })).rejects.toThrow(
      "Plain workspace scope changed into or under a Git repo.",
    );
    await rm(join(cwd, ".git"), { recursive: true });
    await captureTreeState({ scope });

    await rename(home, join(root, "old-home"));
    await mkdir(home);
    await expect(captureTreeState({ scope })).rejects.toThrow(
      "Unsafe birdHome: directory identity drifted.",
    );
  });

  it("refuses a Magpie home that was replaced during the scan", async () => {
    const { root, home, scope } = await createPlanHarness({ git: true });
    const gitEnv = await writeFakeGit({
      root,
      script: `case "$*" in *ls-files*) mkdir '${root}/once' 2>/dev/null && mv '${home}' '${root}/old-home' && mkdir '${home}';; esac`,
    });
    await expect(captureTreeState({ scope, gitEnv })).rejects.toThrow(
      "Unsafe birdHome: directory identity drifted.",
    );
  });

  it("refuses a repository that could not be inspected", async () => {
    const { scope } = await createPlanHarness();
    await expect(
      captureTreeState({
        scope: {
          ...scope,
          git: { status: "error", reason: "Git repository inspection failed." },
        },
      }),
    ).rejects.toThrow("Git repository inspection failed.");
  });

  it("refuses to capture when the given Git environment has no git", async () => {
    const { root, scope } = await createPlanHarness({ git: true });
    await expect(
      captureTreeState({ scope, gitEnv: { PATH: join(root, "no-git") } }),
    ).rejects.toThrow("Workspace Git root changed from captured scope.");
  });

  it("changes neither the project nor its index", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    const before = await captureTreeState({ scope });
    expect(await captureTreeState({ scope, retained: before })).toEqual(before);
    expect(
      await runCheckpointGit({
        repositoryDirectory: cwd,
        args: ["status", "--porcelain"],
      }),
    ).toBe("");
  });
});

describe("diffTreeStates", () => {
  it("finds a changed mode and a changed file of the same size", async () => {
    const { before, after } = await _captureAround(async (cwd) => {
      await chmod(join(cwd, "src", "date.ts"), 0o755);
    });
    expect(diffTreeStates({ before, after })).toEqual([
      { path: "src/date.ts", change: "changed" },
    ]);

    const edited = await _captureAround(async (cwd) => {
      await writeFile(join(cwd, "src", "date.ts"), "return NULL\n");
    });
    expect(edited.after.files[0]?.size).toBe(edited.before.files[0]?.size);
    expect(diffTreeStates(edited)).toEqual([
      { path: "src/date.ts", change: "changed" },
    ]);
  });

  it("lists added, changed and deleted files by path", async () => {
    const { before, after } = await _captureAround(async (cwd) => {
      await writeFile(join(cwd, "z.ts"), "");
      await writeFile(join(cwd, "__proto__"), "");
      await rename(join(cwd, "src", "date.ts"), join(cwd, "src", "day.ts"));
    });
    expect(diffTreeStates({ before, after })).toEqual([
      { path: "__proto__", change: "added" },
      { path: "src/date.ts", change: "deleted" },
      { path: "src/day.ts", change: "added" },
      { path: "z.ts", change: "added" },
    ]);
    expect(diffTreeStates({ before: after, after: before })).toEqual([
      { path: "__proto__", change: "deleted" },
      { path: "src/date.ts", change: "added" },
      { path: "src/day.ts", change: "deleted" },
      { path: "z.ts", change: "deleted" },
    ]);
    expect(diffTreeStates({ before: after, after })).toEqual([]);
  });

  it("finds an edited __proto__ file", () => {
    const createState = (content: string): TreeState => {
      return {
        files: [_createTreeFile({ path: "__proto__", content })],
        absent: [],
      };
    };
    expect(
      diffTreeStates({ before: createState("a"), after: createState("b") }),
    ).toEqual([{ path: "__proto__", change: "changed" }]);
  });

  it("reports an ignored file that the older state did not know", () => {
    const made = _createTreeFile({ path: "made.txt", content: "a" });
    expect(
      diffTreeStates({
        before: { files: [], absent: [] },
        after: { files: [], absent: [], ignored: [made] },
      }),
    ).toEqual([{ path: "made.txt", change: "added" }]);
  });

  it("does not report a path that is missing on both sides", () => {
    expect(
      diffTreeStates({
        before: { files: [], absent: ["old.ts"] },
        after: { files: [], absent: [] },
      }),
    ).toEqual([]);
  });
});
