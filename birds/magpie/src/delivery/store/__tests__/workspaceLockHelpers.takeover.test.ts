import { unlinkSync, writeFileSync } from "node:fs";
import { link, readdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { RecordIo } from "../../../privateRecords/privateRecords.types.ts";
import { withWorkspaceBuildLock } from "../workspaceLockHelpers.ts";
import {
  DEAD_PROCESS_ID,
  LIVE_PROCESS_ID,
  OTHER_BUILD_ID,
  OWN_BUILD_ID,
  buildLockText,
  createLockFixture,
  getEndedProcessId,
  plantLock,
  readLockState,
  startLockContender,
} from "./workspaceLockTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

const DEAD_LOCK_TEXT = buildLockText({
  buildId: "d".repeat(32),
  processId: DEAD_PROCESS_ID,
});

const OTHER_LOCK_TEXT = buildLockText({
  buildId: OTHER_BUILD_ID,
  processId: LIVE_PROCESS_ID,
});

/** Reports every process as alive except the planted dead one. */
function _isProcessAlive(processId: number): boolean {
  return processId !== DEAD_PROCESS_ID;
}

/** Creates a project whose lock belongs to a dead process. */
async function _createDeadLockFixture(): ReturnType<typeof createLockFixture> {
  const fixture = await createLockFixture();
  await plantLock({ lockPath: fixture.lockPath, text: DEAD_LOCK_TEXT });
  return fixture;
}

/** Creates a promise that one side waits for and the other side opens. */
function _createGate(): { open: () => void; opened: Promise<void> } {
  let resolveOpened: (() => void) | undefined;
  const opened = new Promise<void>((resolve) => {
    resolveOpened = resolve;
  });
  return {
    open: () => {
      resolveOpened?.();
    },
    opened,
  };
}

describe("taking over a dead workspace lock", () => {
  it("leaves the lock of a process that took over first", async () => {
    const { scope, lockPath } = await _createDeadLockFixture();
    const run = vi.fn();

    await expect(
      withWorkspaceBuildLock({
        scope,
        buildId: OWN_BUILD_ID,
        processId: process.pid,
        isProcessAlive: (processId) => {
          if (processId === DEAD_PROCESS_ID) {
            unlinkSync(lockPath);
            writeFileSync(lockPath, OTHER_LOCK_TEXT, { mode: 0o600 });
          }
          return _isProcessAlive(processId);
        },
        run,
      }),
    ).rejects.toThrow(
      `Build ${OTHER_BUILD_ID} (process ${LIVE_PROCESS_ID}) is already working in this folder.`,
    );
    expect(run).not.toHaveBeenCalled();
    expect(await readLockState(lockPath)).toMatchObject({
      links: 1n,
      text: OTHER_LOCK_TEXT,
    });
    expect(await readdir(dirname(lockPath))).toHaveLength(1);
  });

  it("never hides a new lock while it finds out that the dead one is gone", async () => {
    const { scope, lockPath } = await _createDeadLockFixture();
    const wasLockVisible: boolean[] = [];
    const recordVisibility = async (): Promise<void> => {
      const state = await readLockState(lockPath).catch(() => {
        return undefined;
      });
      wasLockVisible.push(state?.text === OTHER_LOCK_TEXT);
    };
    const io: RecordIo = {
      link: async (existingPath, newPath) => {
        await unlink(lockPath);
        await plantLock({ lockPath, text: OTHER_LOCK_TEXT });
        await link(existingPath, newPath);
        await recordVisibility();
      },
      unlink: async (path) => {
        await unlink(path);
        await recordVisibility();
      },
    };

    await expect(
      withWorkspaceBuildLock({
        scope,
        buildId: OWN_BUILD_ID,
        processId: process.pid,
        isProcessAlive: _isProcessAlive,
        run: vi.fn(),
        io,
      }),
    ).rejects.toThrow(`Build ${OTHER_BUILD_ID}`);
    expect(wasLockVisible).toEqual([true, true]);
  });

  it("lets nobody else in while one process removes the dead lock", async () => {
    const { scope, lockPath } = await _createDeadLockFixture();
    const rivalRun = vi.fn();
    const rivalErrors: unknown[] = [];
    const io: RecordIo = {
      unlink: async (path) => {
        if (path === lockPath && rivalErrors.length === 0) {
          await withWorkspaceBuildLock({
            scope,
            buildId: OTHER_BUILD_ID,
            processId: LIVE_PROCESS_ID,
            isProcessAlive: _isProcessAlive,
            run: rivalRun,
          }).catch((error: unknown) => {
            rivalErrors.push(error);
          });
        }
        await unlink(path);
      },
    };

    const result = await withWorkspaceBuildLock({
      scope,
      buildId: OWN_BUILD_ID,
      processId: process.pid,
      isProcessAlive: _isProcessAlive,
      run: async () => {
        return "ran";
      },
      io,
    });

    expect(result).toBe("ran");
    expect(rivalRun).not.toHaveBeenCalled();
    expect(rivalErrors).toEqual([
      expect.objectContaining({
        message: `The workspace lock ${lockPath} cannot be read or taken over.`,
      }),
    ]);
  });

  it("lets only one of two processes that read the dead lock remove it", async () => {
    const { scope, lockPath } = await _createDeadLockFixture();
    const hasRivalRead = _createGate();
    const canRivalClaim = _createGate();
    const rivalRun = vi.fn();
    const rival = withWorkspaceBuildLock({
      scope,
      buildId: OTHER_BUILD_ID,
      processId: LIVE_PROCESS_ID,
      isProcessAlive: _isProcessAlive,
      run: rivalRun,
      io: {
        link: async (existingPath, newPath) => {
          hasRivalRead.open();
          await canRivalClaim.opened;
          await link(existingPath, newPath);
        },
      },
    });
    const rivalOutcome = Promise.allSettled([rival]);
    await hasRivalRead.opened;

    const result = await withWorkspaceBuildLock({
      scope,
      buildId: OWN_BUILD_ID,
      processId: process.pid,
      isProcessAlive: _isProcessAlive,
      run: async () => {
        return (await readLockState(lockPath)).text;
      },
      io: {
        unlink: async (path) => {
          if (path === lockPath) {
            canRivalClaim.open();
            await rivalOutcome;
          }
          await unlink(path);
        },
      },
    });

    expect(result).toContain(OWN_BUILD_ID);
    expect(rivalRun).not.toHaveBeenCalled();
    expect(await rivalOutcome).toMatchObject([{ status: "rejected" }]);
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it("creates its own lock when the dead one disappears", async () => {
    const { scope, lockPath } = await _createDeadLockFixture();

    await withWorkspaceBuildLock({
      scope,
      buildId: OWN_BUILD_ID,
      processId: process.pid,
      isProcessAlive: (processId) => {
        unlinkSync(lockPath);
        return _isProcessAlive(processId);
      },
      run: async () => {
        expect((await readLockState(lockPath)).text).toContain(OWN_BUILD_ID);
      },
    });
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it("waits for the content of a lock that is still being written", async () => {
    const { scope, lockPath } = await createLockFixture();
    await plantLock({ lockPath, text: "" });
    setTimeout(() => {
      writeFileSync(lockPath, OTHER_LOCK_TEXT);
    }, 30);

    await expect(
      withWorkspaceBuildLock({
        scope,
        buildId: OWN_BUILD_ID,
        processId: process.pid,
        isProcessAlive: _isProcessAlive,
        run: vi.fn(),
      }),
    ).rejects.toThrow(`Build ${OTHER_BUILD_ID} (process ${LIVE_PROCESS_ID})`);
  });

  it("lets exactly one of two real processes take over", async () => {
    const { cwd, home, lockPath } = await createLockFixture();
    for (const round of [1, 2, 3]) {
      await plantLock({
        lockPath,
        text: buildLockText({
          buildId: "d".repeat(32),
          processId: getEndedProcessId(),
        }),
      });
      const contenders = await Promise.all(
        [OWN_BUILD_ID, OTHER_BUILD_ID].map((buildId) => {
          return startLockContender({ cwd, home, buildId });
        }),
      );
      contenders.forEach((contender) => {
        contender.start();
      });
      const lines = await Promise.all(
        contenders.map((contender) => {
          return contender.readLine();
        }),
      );
      const winnerIndex = lines.indexOf("won");
      const winner = contenders[winnerIndex];
      const loserLine = lines[1 - winnerIndex];

      expect(winner, `round ${round}: ${lines.join(" | ")}`).toBeDefined();
      expect(loserLine).toMatch(/^refused /);
      expect(loserLine).toContain(lockPath);
      expect((await readLockState(lockPath)).text).toBe(
        buildLockText({
          buildId: winner?.buildId ?? "",
          processId: winner?.processId ?? 0,
        }),
      );
      expect(await readdir(dirname(lockPath))).toHaveLength(1);
      await Promise.all(
        contenders.map((contender) => {
          return contender.finish();
        }),
      );
      expect(await readdir(dirname(lockPath))).toEqual([]);
    }
  }, 30_000);
});
