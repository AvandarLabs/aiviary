import { chmod, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createRejectedFix,
  expectUndone,
  readFolder,
  writeFiles,
} from "./undoTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("undoFix", () => {
  it.each([
    ["a plain folder", false],
    ["a Git repository", true],
  ])("puts every kind of change back in %s", async (_name, git) => {
    const fix = await createRejectedFix({ git });
    await expectUndone(fix, await fix.undo());

    // The fix created this folder, so nothing of it stays.
    await expect(lstat(join(fix.cwd, "lib"))).rejects.toThrow("ENOENT");
    expect(await readFolder(join(fix.copiesDirectory, "files"))).toEqual({
      "lib/deep/added.ts": "added\n",
      "src/date.ts": "return undefined\n",
      "src/new.ts": "new\n",
      "src/run.sh": "echo hi\n",
    });
    // Private copies are not executable, so their real modes are listed.
    const list = await readFile(join(fix.copiesDirectory, "files.json"));
    expect(JSON.parse(list.toString("utf8"))).toMatchObject({
      version: 1,
      files: [
        { path: "lib/deep/added.ts", mode: "0644" },
        { path: "src/date.ts" },
        { path: "src/new.ts" },
        { path: "src/run.sh", mode: "0755" },
      ],
    });
    const copy = await lstat(join(fix.copiesDirectory, "files/src/run.sh"));
    expect(copy.mode & 0o777).toBe(0o600);
  });

  it("can be repeated", async () => {
    const fix = await createRejectedFix();
    await fix.undo();
    await expectUndone(fix, await fix.undo());
  });

  it("puts back a folder that a file replaced", async () => {
    const fix = await createRejectedFix({
      files: { "data/deep/a.txt": "a\n" },
      applyFix: async (cwd) => {
        await rm(join(cwd, "data"), { recursive: true });
        await writeFiles(cwd, { data: "a file\n" });
      },
    });
    await expectUndone(fix, await fix.undo());
    await expectUndone(fix, await fix.undo());
  });

  it("puts back a file whose name changed only in case", async () => {
    const fix = await createRejectedFix({
      files: { "Name.ts": "one\n" },
      applyFix: async (cwd) => {
        await rename(join(cwd, "Name.ts"), join(cwd, "name.ts"));
      },
    });
    await expectUndone(fix, await fix.undo());
    await expectUndone(fix, await fix.undo());
    expect(await readFolder(fix.cwd)).toHaveProperty(["Name.ts"], "one\n");
  });

  it("restores special modes and an empty file", async () => {
    const fix = await createRejectedFix({
      files: { empty: "" },
      applyFix: async (cwd) => {
        await writeFiles(cwd, { empty: "filled\n" });
        await chmod(join(cwd, "empty"), 0o400);
      },
    });
    await expectUndone(fix, await fix.undo());
  });

  it.each<[string, Record<string, string>, Record<string, string>]>([
    [
      "changed",
      { ".gitignore": "*.log\n", "run.log": "mine\n" },
      { ".gitignore": "\n" },
    ],
    [
      "added",
      { ".gitignore": "*.log\n", "logs/run.log": "mine\n" },
      { "logs/.gitignore": "!*.log\n" },
    ],
  ])(
    "keeps a file that only a %s ignore rule showed",
    async (_name, files, fixFiles) => {
      // Magpie cannot tell whether the fix made the file, so it stays.
      const fix = await createRejectedFix({
        git: true,
        files,
        applyFix: async (cwd) => {
          await writeFiles(cwd, { ...fixFiles, "src/new.ts": "new\n" });
        },
      });
      const logPath = Object.keys(files).find((path) => {
        return path.endsWith(".log");
      });
      expect(JSON.stringify(fix.pending.before)).not.toContain(".log");
      expect(JSON.stringify(fix.pending.after)).toContain(logPath);

      await expectUndone(fix, await fix.undo());
      await expectUndone(fix, await fix.undo());
      expect(await readFile(join(fix.cwd, logPath ?? ""), "utf8")).toBe(
        "mine\n",
      );
    },
  );

  it("leaves a folder that holds something else", async () => {
    const fix = await createRejectedFix({
      git: true,
      files: { ".gitignore": "*.log\n" },
      applyFix: async (cwd) => {
        await writeFiles(cwd, { "out/a.ts": "a\n", "out/run.log": "log\n" });
        await mkdir(join(cwd, "out/empty"));
      },
    });
    await expectUndone(fix, await fix.undo());
    expect(await readFolder(join(fix.cwd, "out"))).toEqual({
      "run.log": "log\n",
    });
  });
});
