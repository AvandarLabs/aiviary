import { readdir, rm } from "node:fs/promises";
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
function _isProjectTemp(fix: RejectedFix, path: string): boolean {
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

type FixOptions = Parameters<typeof createRejectedFix>[0];

/** A folder that becomes a file, and an ignore rule that the fix removes. */
const _SWAP_FIX: FixOptions = {
  git: true,
  files: { ".gitignore": "*.log\n", "data/a.txt": "a\n", "run.log": "mine\n" },
  applyFix: async (cwd) => {
    await rm(join(cwd, "data"), { recursive: true });
    await writeFiles(cwd, { ".gitignore": "\n", data: "a file\n" });
  },
};

/** Lists every change that a whole undo makes to the disk. */
async function _listSteps(options: FixOptions): Promise<IoStep[]> {
  const steps: IoStep[] = [];
  const fix = await createRejectedFix(options);
  const io = createObservedIo((step) => {
    steps.push(step);
  });
  await expectUndone(fix, await fix.undo(io));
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
        const { reason } = await expectStopped(fix, await fix.undo(io));
        expect(reason).toContain("Simulated crash");

        await expectUndone(fix, await fix.undo());
        await _expectNoTemps(fix);
        await cleanupCheckpointTestFixtures();
      }
    },
    120_000,
  );

  it("stops when the disk is full at the third file", async () => {
    const fix = await createRejectedFix({
      applyFix: async (cwd) => {
        await writeFiles(cwd, {
          "src/date.ts": "1\n",
          "src/keep.ts": "2\n",
          "src/old.ts": "3\n",
          "src/run.sh": "4\n",
        });
      },
    });
    let fileCount = 0;
    const fullDisk = createObservedIo(({ kind, path }) => {
      if (kind === "write" && _isProjectTemp(fix, path)) {
        fileCount += 1;
        if (fileCount === 3) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          });
        }
      }
    });
    const { reason, steps } = await expectStopped(
      fix,
      await fix.undo(fullDisk),
    );

    expect(reason).toContain("ENOSPC");
    expect(steps).toContain(fix.copiesDirectory);
    expect(steps).toMatch(/Put back src\/old\.ts with mode 0644 from .*files/);
    expect(steps).toContain("Put back src/run.sh");
    expect(steps).not.toMatch(/Put back src\/(date|keep)\.ts/);
    await _expectNoTemps(fix);
    await expectUndone(fix, await fix.undo());
  });

  it("leaves no partial file where the copies are kept", async () => {
    const fix = await createRejectedFix();
    const io = createObservedIo(({ kind, path }) => {
      if (kind === "write" && path.startsWith(fix.copiesDirectory)) {
        throw new Error("ENOSPC: no space left on device");
      }
    });
    const { steps } = await expectStopped(fix, await fix.undo(io));

    expect(steps).toMatch(/not copied/);
    expect(await readdir(join(fix.copiesDirectory, "files/lib/deep"))).toEqual(
      [],
    );
    expect(await readFolder(fix.copiesDirectory)).toEqual({});
    await expectUndone(fix, await fix.undo());
  });
});
