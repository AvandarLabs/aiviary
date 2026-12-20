import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readTracker = vi.hoisted(() => {
  return {
    watchedPrefixes: [] as string[],
    foreignReads: 0,
    activeOpens: 0,
    maxConcurrentOpens: 0,
    lastOpenFlags: undefined as number | undefined,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const recordIfWatched = (target: unknown): void => {
    const asString = typeof target === "string" ? target : String(target);
    if (
      readTracker.watchedPrefixes.some((prefix) => {
        return asString === prefix || asString.startsWith(`${prefix}/`);
      })
    ) {
      readTracker.foreignReads += 1;
    }
  };
  return {
    ...actual,
    open: (async (
      path: Parameters<typeof actual.open>[0],
      flags?: Parameters<typeof actual.open>[1],
      ...rest: unknown[]
    ) => {
      recordIfWatched(path);
      if (typeof flags === "number") {
        readTracker.lastOpenFlags = flags;
      }
      readTracker.activeOpens += 1;
      readTracker.maxConcurrentOpens = Math.max(
        readTracker.maxConcurrentOpens,
        readTracker.activeOpens,
      );
      try {
        return await (actual.open as (...args: unknown[]) => Promise<unknown>)(
          path,
          flags,
          ...rest,
        );
      } finally {
        readTracker.activeOpens -= 1;
      }
    }) as typeof actual.open,
    readFile: ((
      path: Parameters<typeof actual.readFile>[0],
      ...rest: unknown[]
    ) => {
      recordIfWatched(path);
      return (actual.readFile as (...args: unknown[]) => unknown)(
        path,
        ...rest,
      );
    }) as typeof actual.readFile,
  };
});

import { assertBirdSession } from "../../index.ts";
import { resolvePinnedPi } from "../../pinnedPi/pinnedPi.ts";
import {
  createPrivateLaunch,
  readPrivateConfigDir,
} from "../../privateLaunch/privateLaunch.ts";
import { encodeSessionCwd, resolveSessionArgs } from "../birdSessions.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

async function _writeSession(options: {
  dir: string;
  fileName: string;
  id: string;
  cwd: string;
}): Promise<string> {
  await mkdir(options.dir, { recursive: true });
  const filePath = join(options.dir, options.fileName);
  const header = {
    type: "session",
    version: 3,
    id: options.id,
    timestamp: "2026-12-18T00:00:00.000Z",
    cwd: options.cwd,
  };
  await writeFile(filePath, `${JSON.stringify(header)}\n`);
  return filePath;
}

beforeEach(() => {
  readTracker.watchedPrefixes = [];
  readTracker.foreignReads = 0;
  readTracker.activeOpens = 0;
  readTracker.maxConcurrentOpens = 0;
  readTracker.lastOpenFlags = undefined;
});

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("birdSessions confinement and concurrency", () => {
  it("rejects sessions whose destination cwd is missing or collides with configDir", async () => {
    const pi = await resolvePinnedPi();
    const base = await _makeTempDir("bird-sessions-cwd-");
    const home = join(base, "home");
    const workCwd = join(base, "work");
    const otherCwd = join(base, "other-work");
    await mkdir(home, { mode: 0o700 });
    await mkdir(workCwd);
    await mkdir(otherCwd);

    const launch = await createPrivateLaunch({ home, cwd: workCwd, pi });
    try {
      const configDir = await readPrivateConfigDir(launch.packageDir);
      const sessionDir = join(
        home,
        "agent",
        "sessions",
        encodeSessionCwd(workCwd),
      );
      const missingCwdSession = await _writeSession({
        dir: sessionDir,
        fileName: "missing-cwd.jsonl",
        id: "missing-1",
        cwd: join(base, "does-not-exist"),
      });
      await expect(
        assertBirdSession({
          sessionDir,
          target: missingCwdSession,
          packageDir: launch.packageDir,
        }),
      ).rejects.toThrow(/does not exist|cwd/i);
      await expect(
        resolveSessionArgs({
          home,
          cwd: workCwd,
          args: ["--session", missingCwdSession],
          packageDir: launch.packageDir,
        }),
      ).rejects.toThrow(/does not exist|cwd/i);

      const collidingCwdSession = await _writeSession({
        dir: sessionDir,
        fileName: "colliding-cwd.jsonl",
        id: "collide-1",
        cwd: otherCwd,
      });
      await expect(
        assertBirdSession({
          sessionDir,
          target: collidingCwdSession,
          packageDir: launch.packageDir,
        }),
      ).resolves.toBeUndefined();

      await symlink("/nonexistent/collision", join(otherCwd, configDir));
      await expect(
        assertBirdSession({
          sessionDir,
          target: collidingCwdSession,
          packageDir: launch.packageDir,
        }),
      ).rejects.toThrow(/collision/i);
      await expect(
        resolveSessionArgs({
          home,
          cwd: workCwd,
          args: ["--session", collidingCwdSession],
          packageDir: launch.packageDir,
        }),
      ).rejects.toThrow(/collision/i);

      const aliasCwd = join(base, "alias-work");
      await symlink(workCwd, aliasCwd);
      const aliasCwdSession = await _writeSession({
        dir: sessionDir,
        fileName: "alias-cwd.jsonl",
        id: "alias-1",
        cwd: aliasCwd,
      });
      await expect(
        assertBirdSession({
          sessionDir,
          target: aliasCwdSession,
          packageDir: launch.packageDir,
        }),
      ).rejects.toThrow(/symlink/i);
    } finally {
      await launch.dispose();
    }
  });

  it("skips falsy JSON lines, accepts empty-string header ids, and resolves relative continue cwd against options.cwd", async () => {
    const base = await _makeTempDir("bird-sessions-headers-");
    const workCwd = join(base, "work");
    const invalidCwd = join(base, "does-not-exist");
    await mkdir(workCwd);
    expect(workCwd).not.toBe(process.cwd());

    const makeIsolatedStore = async (
      name: string,
      content: string,
    ): Promise<{ home: string; filePath: string }> => {
      const home = join(base, name);
      const sessionDir = join(
        home,
        "agent",
        "sessions",
        encodeSessionCwd(workCwd),
      );
      await mkdir(sessionDir, { recursive: true });
      const filePath = join(sessionDir, "2026-12-18_case.jsonl");
      await writeFile(filePath, content);
      return { home, filePath };
    };

    const falsyInvalid = `null\n${JSON.stringify({ type: "session", id: "falsy-1", cwd: invalidCwd })}\n`;
    const falsyMulti = `false\n0\n""\n${JSON.stringify({ type: "session", id: "falsy-2", cwd: invalidCwd })}\n`;
    const emptyIdInvalid = `${JSON.stringify({ type: "session", id: "", cwd: invalidCwd })}\n`;
    const falsyDot = `null\n${JSON.stringify({ type: "session", id: "falsy-1", cwd: "." })}\n`;
    const emptyIdDot = `${JSON.stringify({ type: "session", id: "", cwd: "." })}\n`;

    const falsyStore = await makeIsolatedStore("home-falsy", falsyInvalid);
    await expect(
      resolveSessionArgs({ home: falsyStore.home, cwd: workCwd, args: ["-r"] }),
    ).rejects.toThrow(/does not exist|cwd/i);
    await expect(
      resolveSessionArgs({
        home: falsyStore.home,
        cwd: workCwd,
        args: ["--resume"],
      }),
    ).rejects.toThrow(/does not exist|cwd/i);
    await expect(
      resolveSessionArgs({
        home: falsyStore.home,
        cwd: workCwd,
        args: ["--session-id", "falsy-1"],
      }),
    ).rejects.toThrow(/does not exist|cwd/i);

    const falsyMultiStore = await makeIsolatedStore(
      "home-falsy-multi",
      falsyMulti,
    );
    await expect(
      resolveSessionArgs({
        home: falsyMultiStore.home,
        cwd: workCwd,
        args: ["--session-id", "falsy-2"],
      }),
    ).rejects.toThrow(/does not exist|cwd/i);

    const emptyIdStore = await makeIsolatedStore(
      "home-empty-id",
      emptyIdInvalid,
    );
    await expect(
      resolveSessionArgs({
        home: emptyIdStore.home,
        cwd: workCwd,
        args: ["-r"],
      }),
    ).rejects.toThrow(/does not exist|cwd/i);
    await expect(
      resolveSessionArgs({
        home: emptyIdStore.home,
        cwd: workCwd,
        args: ["--session-id", ""],
      }),
    ).rejects.toThrow(/session id/i);

    const falsyDotStore = await makeIsolatedStore("home-falsy-dot", falsyDot);
    await expect(
      resolveSessionArgs({
        home: falsyDotStore.home,
        cwd: workCwd,
        args: ["-c"],
      }),
    ).rejects.toThrow(/absolute/i);
    await expect(
      resolveSessionArgs({
        home: falsyDotStore.home,
        cwd: workCwd,
        args: ["--continue"],
      }),
    ).rejects.toThrow(/absolute/i);
    await expect(
      resolveSessionArgs({
        home: falsyDotStore.home,
        cwd: workCwd,
        args: ["--session-id", "falsy-1"],
      }),
    ).rejects.toThrow(/absolute/i);

    const emptyIdDotStore = await makeIsolatedStore(
      "home-empty-id-dot",
      emptyIdDot,
    );
    await expect(
      resolveSessionArgs({
        home: emptyIdDotStore.home,
        cwd: workCwd,
        args: ["-c"],
      }),
    ).rejects.toThrow(/absolute/i);
    await expect(
      resolveSessionArgs({
        home: emptyIdDotStore.home,
        cwd: workCwd,
        args: ["--continue"],
      }),
    ).rejects.toThrow(/absolute/i);
  });
});
