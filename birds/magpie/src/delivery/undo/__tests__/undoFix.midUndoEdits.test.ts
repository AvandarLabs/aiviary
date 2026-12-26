import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createObservedIo,
  createRejectedFix,
  expectStopped,
  expectUndone,
  readFolder,
  writeFiles,
  type IoStep,
  type RejectedFix,
} from "./undoTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("undoFix stops for a change between two files", () => {
  /** Runs an undo and calls `change` once, right before a matching step. */
  const _undoWithChange = async (
    options: Readonly<{
      fix: RejectedFix;
      isMoment: (step: IoStep) => boolean;
      change: () => Promise<void>;
    }>,
  ) => {
    let hasChanged = false;
    const io = createObservedIo(async (step) => {
      if (!hasChanged && options.isMoment(step)) {
        hasChanged = true;
        await options.change();
      }
    });
    const result = await options.fix.undo(io);
    expect(hasChanged).toBe(true);
    return result;
  };

  it.each([
    ["src/old.ts", "src/old.ts"],
    ["src/run.sh", "src/run.sh"],
  ])("keeps an edit of %s", async (_name, path) => {
    const fix = await createRejectedFix();
    const editedPath = join(fix.cwd, path);
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path: stepPath }) => {
        return kind === "rename" && stepPath === join(fix.cwd, "src/date.ts");
      },
      change: () => {
        return writeFile(editedPath, "by hand\n");
      },
    });

    expect(await readFile(editedPath, "utf8")).toBe("by hand\n");
    const { reason, steps } = await expectStopped({ fix, result });
    expect(reason).toContain(path);
    expect(steps).toContain(`Put back ${path}`);
    expect(steps).not.toContain("Put back src/date.ts");
    expect(steps).toContain(fix.copiesDirectory);
  });

  it("keeps an edit made while the file's replacement was written", async () => {
    const fix = await createRejectedFix();
    const editedPath = join(fix.cwd, "src/date.ts");
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path }) => {
        return kind === "sync" && path.startsWith(join(fix.cwd, "src"));
      },
      change: () => {
        // The same size, and as an editor saves it.
        return writeFile(editedPath, "RETURN undefined\n");
      },
    });

    expect(result.ok).toBe(false);
    expect(await readFile(editedPath, "utf8")).toBe("RETURN undefined\n");
    expect(Object.keys(await readFolder(fix.cwd)).join()).not.toMatch(/tmp/);
  });

  it("does not write through a folder that a link replaced", async () => {
    const fix = await createRejectedFix();
    const outside = join(fix.root, "outside");
    await mkdir(outside);
    await writeFiles({ cwd: outside, files: { "date.ts": "outside\n" } });
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path }) => {
        return kind === "sync" && path.startsWith(join(fix.cwd, "src"));
      },
      change: async () => {
        await rename(join(fix.cwd, "src"), join(fix.root, "moved"));
        await symlink(outside, join(fix.cwd, "src"));
      },
    });

    expect(result.ok).toBe(false);
    expect(await readFolder(outside)).toEqual({ "date.ts": "outside\n" });
    expect(await readFile(join(fix.root, "moved/date.ts"), "utf8")).toBe(
      "return undefined\n",
    );
  });

  it("creates no folder behind a link that appeared", async () => {
    const fix = await createRejectedFix({
      files: { "data/deep/a.txt": "a\n" },
      applyFix: (cwd) => {
        return rm(join(cwd, "data"), { recursive: true });
      },
    });
    const outside = join(fix.root, "outside");
    await mkdir(outside);
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path }) => {
        return kind === "mkdir" && path === join(fix.cwd, "data");
      },
      change: () => {
        return symlink(outside, join(fix.cwd, "data"));
      },
    });

    expect(result.ok).toBe(false);
    expect(await readdir(outside)).toEqual([]);
  });

  it("does not delete through a folder that a link replaced", async () => {
    const fix = await createRejectedFix();
    const outside = join(fix.root, "outside");
    await writeFiles({ cwd: outside, files: { "deep/added.ts": "outside\n" } });
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path }) => {
        return kind === "rename" && path.endsWith("files.json");
      },
      change: async () => {
        await rename(join(fix.cwd, "lib"), join(fix.root, "moved"));
        await symlink(outside, join(fix.cwd, "lib"));
      },
    });

    expect(result.ok).toBe(false);
    expect(await readFolder(outside)).toEqual({ "deep/added.ts": "outside\n" });
  });

  it("reports another file that changed in the meantime", async () => {
    const fix = await createRejectedFix();
    const result = await _undoWithChange({
      fix,
      isMoment: ({ kind, path }) => {
        return kind === "rename" && path === join(fix.cwd, "src/date.ts");
      },
      change: () => {
        return writeFiles({
          cwd: fix.cwd,
          files: {
            "src/keep.ts": "by hand\n",
            "mine.ts": "by hand\n",
          },
        });
      },
    });

    const { reason, steps } = await expectStopped({ fix, result });
    expect(reason).toMatch(/mine\.ts, src\/keep\.ts/);
    expect(steps).toContain("Move mine.ts out of the project");
    expect(steps).toContain("Put back src/keep.ts");
    // Both edits were left alone, and nothing else is left to do.
    expect((await readFolder(fix.cwd))["src/keep.ts"]).toBe("by hand\n");
    await rm(join(fix.cwd, "mine.ts"));
    await writeFiles({ cwd: fix.cwd, files: { "src/keep.ts": "keep\n" } });
    await expectUndone({ fix, result: await fix.undo() });
  });
});
