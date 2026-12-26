import { readFile, readdir, rm } from "node:fs/promises";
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

/** Returns whether a path is a temporary file in the project. */
function _isProjectTemp(
  options: Readonly<{ fix: RejectedFix; path: string }>,
): boolean {
  const { fix, path } = options;
  return path.startsWith(`${fix.cwd}/`) && path.endsWith(".tmp");
}

/** Requires that no temporary file is left in the project. */
async function _expectNoTemps(fix: RejectedFix): Promise<void> {
  const paths = Object.keys(await readFolder(fix.cwd));
  expect(
    paths.filter((path) => {
      return path.endsWith(".tmp");
    }),
  ).toEqual([]);
}

/** Runs an undo in which nothing works any more from a matching step on. */
async function _crashUndo(
  options: Readonly<{ fix: RejectedFix; isCrash: (step: IoStep) => boolean }>,
): Promise<void> {
  const { fix, isCrash } = options;
  let hasCrashed = false;
  const io = createObservedIo((step) => {
    hasCrashed ||= isCrash(step);
    if (hasCrashed) {
      throw new Error("Simulated crash");
    }
  });
  expect((await fix.undo(io)).ok).toBe(false);
  expect(hasCrashed).toBe(true);
}

/** Lists the paths in `files.json`. */
async function _readListedPaths(fix: RejectedFix): Promise<string[]> {
  const text = await readFile(join(fix.copiesDirectory, "files.json"), "utf8");
  const list = JSON.parse(text) as { files: Array<{ path: string }> };
  return list.files.map((file) => {
    return file.path;
  });
}

type FixOptions = Parameters<typeof createRejectedFix>[0];

/** A folder that becomes a file, and an ignore rule that the fix removes. */
const _SWAP_FIX: FixOptions = {
  git: true,
  files: { ".gitignore": "*.log\n", "data/a.txt": "a\n", "run.log": "mine\n" },
  applyFix: async (cwd) => {
    await rm(join(cwd, "data"), { recursive: true });
    await writeFiles({ cwd, files: { ".gitignore": "\n", data: "a file\n" } });
  },
};

/** Lists every change that a whole undo makes to the disk. */
async function _listSteps(options: FixOptions): Promise<IoStep[]> {
  const steps: IoStep[] = [];
  const fix = await createRejectedFix(options);
  const io = createObservedIo((step) => {
    steps.push(step);
  });
  await expectUndone({ fix, result: await fix.undo(io) });
  await cleanupCheckpointTestFixtures();
  return steps;
}

describe("undoFix after an interruption", () => {
  it.each([
    ["every kind of change", {}],
    ["a folder that became a file, and an ignore rule", _SWAP_FIX],
  ])(
    "finishes after a crash at each step, for %s",
    async (_name, options) => {
      const steps = await _listSteps(options);
      expect(steps.length).toBeGreaterThan(20);
      for (const crashAt of steps.keys()) {
        const fix = await createRejectedFix(options);
        let stepCount = 0;
        // Nothing works from the crash on, not even the cleanup.
        const io = createObservedIo(() => {
          if (stepCount === crashAt) {
            throw new Error("Simulated crash");
          }
          stepCount += 1;
        });
        const { reason } = await expectStopped({
          fix,
          result: await fix.undo(io),
        });
        expect(reason).toContain("Simulated crash");

        await expectUndone({ fix, result: await fix.undo() });
        await _expectNoTemps(fix);
        await cleanupCheckpointTestFixtures();
      }
    },
    120_000,
  );

  it("stops when the disk is full at the third file", async () => {
    const fix = await createRejectedFix({
      applyFix: async (cwd) => {
        await writeFiles({
          cwd,
          files: {
            "src/date.ts": "1\n",
            "src/keep.ts": "2\n",
            "src/old.ts": "3\n",
            "src/run.sh": "4\n",
          },
        });
      },
    });
    let fileCount = 0;
    const fullDisk = createObservedIo(({ kind, path }) => {
      if (kind === "write" && _isProjectTemp({ fix, path })) {
        fileCount += 1;
        if (fileCount === 3) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          });
        }
      }
    });
    const { reason, steps } = await expectStopped({
      fix,
      result: await fix.undo(fullDisk),
    });

    expect(reason).toContain("ENOSPC");
    expect(steps).toContain(fix.copiesDirectory);
    expect(steps).toMatch(/Put back src\/old\.ts with mode 0644 from .*files/);
    expect(steps).toContain("Put back src/run.sh");
    expect(steps).not.toMatch(/Put back src\/(date|keep)\.ts/);
    await _expectNoTemps(fix);
    await expectUndone({ fix, result: await fix.undo() });
  });

  it("leaves no partial file where the copies are kept", async () => {
    const fix = await createRejectedFix();
    const io = createObservedIo(({ kind, path }) => {
      if (kind === "write" && path.startsWith(fix.copiesDirectory)) {
        throw new Error("ENOSPC: no space left on device");
      }
    });
    const { steps } = await expectStopped({ fix, result: await fix.undo(io) });

    expect(steps).toMatch(/not copied/);
    expect(await readdir(join(fix.copiesDirectory, "files/lib/deep"))).toEqual(
      [],
    );
    expect(await readFolder(fix.copiesDirectory)).toEqual({});
    await expectUndone({ fix, result: await fix.undo() });
  });

  it("names the copies of a crashed undo when an edit stops the next", async () => {
    const fix = await createRejectedFix();
    await _crashUndo({
      fix,
      isCrash: ({ kind, path }) => {
        return kind === "open" && path.includes("src/.magpie-undo-");
      },
    });
    await _crashUndo({
      fix,
      isCrash: ({ kind, path }) => {
        return kind === "rename" && path === join(fix.cwd, "src/old.ts");
      },
    });
    // The fix's version of this file is now only in the private copies.
    expect((await readFolder(fix.cwd))["src/date.ts"]).toBe("return null\n");
    await writeFiles({ cwd: fix.cwd, files: { "src/keep.ts": "by hand\n" } });
    const { reason, steps } = await expectStopped({
      fix,
      result: await fix.undo(),
    });

    expect(reason).toContain("src/keep.ts");
    expect(steps).toContain(join(fix.copiesDirectory, "files"));
    expect(steps).toContain("files.json");
    expect(steps).not.toMatch(/not copied|Save/);
  });

  it("names each copy when a crash left only some of them", async () => {
    const fix = await createRejectedFix();
    await _crashUndo({
      fix,
      isCrash: ({ kind, path }) => {
        return (
          kind === "rename" &&
          path === join(fix.copiesDirectory, "files/src/new.ts")
        );
      },
    });
    await writeFiles({ cwd: fix.cwd, files: { "src/keep.ts": "by hand\n" } });
    const { steps } = await expectStopped({ fix, result: await fix.undo() });

    expect(steps).toContain(
      `Only these files are as the fix left them in ${join(fix.copiesDirectory, "files")}: lib/deep/added.ts (mode 0644), src/date.ts (mode 0644).`,
    );
    expect(steps).not.toContain("files.json");
  });

  it("does not name a copy that is damaged", async () => {
    const fix = await createRejectedFix();
    await _crashUndo({
      fix,
      isCrash: ({ path }) => {
        return path.startsWith(`${fix.cwd}/`);
      },
    });
    await writeFiles({
      cwd: join(fix.copiesDirectory, "files"),
      files: {
        "src/date.ts": "other\n",
      },
    });
    const { steps } = await expectStopped({ fix, result: await fix.undo() });

    expect(steps).toContain("src/new.ts (mode 0644)");
    expect(steps).not.toContain("src/date.ts (mode");
  });

  it("lists only versions that it copied, also after a second try", async () => {
    const fix = await createRejectedFix();
    // A person puts one file back, so its other version is not copied.
    await writeFiles({
      cwd: fix.cwd,
      files: { "src/date.ts": "return null\n" },
    });
    await _crashUndo({
      fix,
      isCrash: ({ path }) => {
        return path.startsWith(`${fix.cwd}/`);
      },
    });
    const otherPaths = ["lib/deep/added.ts", "src/new.ts", "src/run.sh"];
    expect(await _readListedPaths(fix)).toEqual(otherPaths);

    // The person changes their mind, so the next undo copies that file too.
    await writeFiles({
      cwd: fix.cwd,
      files: { "src/date.ts": "return undefined\n" },
    });
    await expectUndone({ fix, result: await fix.undo() });
    expect(await _readListedPaths(fix)).toEqual(
      [...otherPaths, "src/date.ts"].sort(),
    );
  });
});
