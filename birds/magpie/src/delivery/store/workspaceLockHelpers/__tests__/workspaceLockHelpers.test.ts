import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  pathExists,
  wrapFileHandle,
} from "../../../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPlanningScope } from "../../../../planning/workspace/workspaceHelpers.ts";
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
} from "./workspaceLockTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

const OWN_LOCK = { buildId: OWN_BUILD_ID, processId: process.pid };

describe("withWorkspaceBuildLock", () => {
  it("holds one private lock while it runs and removes it afterwards", async () => {
    const { scope, lockPath } = await createLockFixture();
    expect(await pathExists(dirname(lockPath))).toBe(false);

    const result = await withWorkspaceBuildLock({
      ...OWN_LOCK,
      scope,
      run: async () => {
        const stats = await lstat(lockPath);
        expect(stats.mode & 0o7777).toBe(0o600);
        expect((await lstat(dirname(lockPath))).mode & 0o7777).toBe(0o700);
        expect((await readLockState(lockPath)).text).toBe(
          buildLockText(OWN_LOCK),
        );
        return "finished";
      },
    });

    expect(result).toBe("finished");
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it("removes the lock and keeps the error when the work fails", async () => {
    const { scope, lockPath } = await createLockFixture();
    const failure = new Error("The step failed.");

    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        run: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it("refuses a second build in the same folder but not in another one", async () => {
    const { root, home, scope, lockPath } = await createLockFixture();
    const otherCwd = join(root, "other");
    await mkdir(otherCwd);
    const otherScope = await createPlanningScope({
      cwd: otherCwd,
      home,
      create: false,
    });
    const run = vi.fn(async () => {
      return "ran";
    });

    await withWorkspaceBuildLock({
      ...OWN_LOCK,
      scope,
      run: async () => {
        await expect(
          withWorkspaceBuildLock({
            scope,
            buildId: OTHER_BUILD_ID,
            processId: process.pid,
            run,
          }),
        ).rejects.toMatchObject({
          message: `Build ${OWN_BUILD_ID} (process ${process.pid}) is already working in this folder. Its lock is ${lockPath}.`,
          fix: `Wait for that build to finish, then retry the same command. If process ${process.pid} is not a Magpie build, delete the lock file first.`,
        });
        expect(run).not.toHaveBeenCalled();
        await withWorkspaceBuildLock({
          scope: otherScope,
          buildId: OTHER_BUILD_ID,
          processId: process.pid,
          run,
        });
        expect(run).toHaveBeenCalledOnce();
      },
    });
  });

  it("takes over the lock of a process that really ended", async () => {
    const { scope, lockPath } = await createLockFixture();
    const endedProcessId = getEndedProcessId();
    await plantLock({
      lockPath,
      text: buildLockText({
        buildId: OTHER_BUILD_ID,
        processId: endedProcessId,
      }),
    });

    await withWorkspaceBuildLock({
      ...OWN_LOCK,
      scope,
      run: async () => {
        expect((await readLockState(lockPath)).text).toBe(
          buildLockText(OWN_LOCK),
        );
        expect(await readdir(dirname(lockPath))).toHaveLength(1);
      },
    });
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it.runIf(process.getuid?.() !== 0)(
    "refuses a process that exists but belongs to someone else",
    async () => {
      const { scope, lockPath } = await createLockFixture();
      await plantLock({
        lockPath,
        text: buildLockText({ buildId: OTHER_BUILD_ID, processId: 1 }),
      });
      const before = await readLockState(lockPath);

      await expect(
        withWorkspaceBuildLock({ ...OWN_LOCK, scope, run: vi.fn() }),
      ).rejects.toThrow(`Build ${OTHER_BUILD_ID} (process 1)`);
      expect(await readLockState(lockPath)).toEqual(before);
    },
  );

  it.each([
    ["an empty file", ""],
    ["malformed JSON", '{"version":1'],
    [
      "another version",
      buildLockText({ buildId: OTHER_BUILD_ID, processId: 7 }).replace(
        '"version":1',
        '"version":2',
      ),
    ],
    [
      "an unknown key",
      `${JSON.stringify({ version: 1, buildId: OTHER_BUILD_ID, processId: 7, host: "a" })}\n`,
    ],
    [
      "a process group",
      buildLockText({ buildId: OTHER_BUILD_ID, processId: -7 }),
    ],
    [
      "the caller's group",
      buildLockText({ buildId: OTHER_BUILD_ID, processId: 0 }),
    ],
    ["a bad build ID", buildLockText({ buildId: "../x", processId: 7 })],
    [
      "too much text",
      buildLockText({ buildId: OTHER_BUILD_ID, processId: 7 }).padEnd(2000),
    ],
  ])("refuses to judge a lock with %s", async (_name, text) => {
    const { scope, lockPath } = await createLockFixture();
    await plantLock({ lockPath, text });
    const before = await readLockState(lockPath);
    const isProcessAlive = vi.fn(() => {
      return false;
    });

    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        isProcessAlive,
        run: vi.fn(),
      }),
    ).rejects.toMatchObject({
      message: `The workspace lock ${lockPath} cannot be read or taken over.`,
      fix: "If no Magpie build is running in this folder, delete the lock file and retry the same command.",
    });
    expect(isProcessAlive).not.toHaveBeenCalled();
    expect(await readLockState(lockPath)).toEqual(before);
  });

  it.each<[string, (lockPath: string, sparePath: string) => Promise<void>]>([
    [
      "readable by others",
      async (lockPath) => {
        await chmod(lockPath, 0o644);
      },
    ],
    [
      "with a second name",
      async (lockPath, sparePath) => {
        await link(lockPath, sparePath);
      },
    ],
    [
      "that is a symlink",
      async (lockPath, sparePath) => {
        await rename(lockPath, sparePath);
        await symlink(sparePath, lockPath);
      },
    ],
  ])("refuses a dead lock %s", async (_name, spoil) => {
    const { root, scope, lockPath } = await createLockFixture();
    await plantLock({
      lockPath,
      text: buildLockText({
        buildId: OTHER_BUILD_ID,
        processId: DEAD_PROCESS_ID,
      }),
    });
    await spoil(lockPath, join(root, "spare"));
    const before = await readLockState(lockPath);

    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        isProcessAlive: () => {
          return false;
        },
        run: vi.fn(),
      }),
    ).rejects.toThrow(`The workspace lock ${lockPath} cannot be read`);
    expect(await readLockState(lockPath)).toEqual(before);
  });

  it("reports a lock that was replaced during the work and leaves it", async () => {
    const { scope, lockPath } = await createLockFixture();
    const otherText = buildLockText({
      buildId: OTHER_BUILD_ID,
      processId: LIVE_PROCESS_ID,
    });
    const replaceLock = async (): Promise<void> => {
      await unlink(lockPath);
      await plantLock({ lockPath, text: otherText });
    };

    await expect(
      withWorkspaceBuildLock({ ...OWN_LOCK, scope, run: replaceLock }),
    ).rejects.toThrow(
      `The workspace lock ${lockPath} was removed or replaced while build ${OWN_BUILD_ID} was running.`,
    );
    expect((await readLockState(lockPath)).text).toBe(otherText);

    await unlink(lockPath);
    const failure = new Error("The step failed.");
    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        run: async () => {
          await replaceLock();
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect((await readLockState(lockPath)).text).toBe(otherText);
  });

  it("reports a lock that was deleted during the work", async () => {
    const { scope, lockPath } = await createLockFixture();

    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        run: () => {
          return unlink(lockPath);
        },
      }),
    ).rejects.toThrow(`The workspace lock ${lockPath} was removed or replaced`);
  });

  it("leaves no lock behind when its content cannot be written", async () => {
    const { scope, lockPath } = await createLockFixture();
    const run = vi.fn();

    await expect(
      withWorkspaceBuildLock({
        ...OWN_LOCK,
        scope,
        run,
        io: {
          open: async (filePath, flags, mode) => {
            return wrapFileHandle({
              handle: await open(filePath, flags, mode),
              onSync: async () => {
                throw new Error("Simulated ENOSPC");
              },
            });
          },
        },
      }),
    ).rejects.toThrow("Simulated ENOSPC");
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(dirname(lockPath))).toEqual([]);
  });

  it.each([
    ["build ID", { buildId: "../escape", processId: process.pid }],
    ["process ID", { buildId: OWN_BUILD_ID, processId: 0 }],
  ])("refuses an invalid %s before touching disk", async (_name, owner) => {
    const { scope, lockPath } = await createLockFixture();

    await expect(
      withWorkspaceBuildLock({ ...owner, scope, run: vi.fn() }),
    ).rejects.toThrow();
    expect(await pathExists(dirname(lockPath))).toBe(false);
  });

  it("refuses a builds folder that others can read", async () => {
    const { scope, lockPath } = await createLockFixture();
    await mkdir(dirname(lockPath), { mode: 0o755 });
    await writeFile(join(dirname(lockPath), "note"), "");

    await expect(
      withWorkspaceBuildLock({ ...OWN_LOCK, scope, run: vi.fn() }),
    ).rejects.toThrow("builds directory: directory permissions must be 0700");
    expect(await pathExists(lockPath)).toBe(false);
  });
});
