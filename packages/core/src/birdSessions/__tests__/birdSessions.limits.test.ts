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

describe("birdSessions Darwin aliases and open bounds", () => {
  it("accepts un-canonicalized Darwin system alias paths without skipping symlink checks", async () => {
    const rawParent = process.platform === "darwin" ? "/tmp" : tmpdir();
    const rawBase = await mkdtemp(join(rawParent, "bird-sessions-raw-"));
    tempDirs.push(rawBase);
    const realBase = await realpath(rawBase);
    if (process.platform === "darwin") {
      expect(rawBase).not.toBe(realBase);
    }

    const rawHome = join(rawBase, "home");
    const realHome = join(realBase, "home");
    const rawCwd = join(rawBase, "work");
    const foreignDir = join(realBase, "foreign");
    await mkdir(rawHome, { mode: 0o700 });
    await mkdir(rawCwd);
    await mkdir(foreignDir);

    const encoded = encodeSessionCwd(rawCwd);
    const rawSessionDir = join(rawHome, "agent", "sessions", encoded);
    const realSessionDir = join(realHome, "agent", "sessions", encoded);
    const rawSessionFile = join(rawSessionDir, "2026-12-18_ok.jsonl");
    const realSessionFile = join(realSessionDir, "2026-12-18_ok.jsonl");
    await _writeSession({
      dir: rawSessionDir,
      fileName: "2026-12-18_ok.jsonl",
      id: "ok-1",
      cwd: rawCwd,
    });
    const foreignFile = await _writeSession({
      dir: foreignDir,
      fileName: "foreign.jsonl",
      id: "foreign-1",
      cwd: rawCwd,
    });
    readTracker.watchedPrefixes = [foreignDir];

    expect(
      await resolveSessionArgs({
        home: rawHome,
        cwd: rawCwd,
        args: ["--session", rawSessionFile],
      }),
    ).toEqual(["--session-dir", realSessionDir, "--session", realSessionFile]);

    expect(
      await resolveSessionArgs({
        home: rawHome,
        cwd: rawCwd,
        args: ["--fork", rawSessionFile],
      }),
    ).toEqual(["--session-dir", realSessionDir, "--fork", realSessionFile]);

    expect(
      await resolveSessionArgs({
        home: rawHome,
        cwd: rawCwd,
        args: ["--export", rawSessionFile],
      }),
    ).toEqual(["--session-dir", realSessionDir, "--export", realSessionFile]);

    expect(
      await resolveSessionArgs({
        home: realHome,
        cwd: rawCwd,
        args: ["--session", rawSessionFile],
      }),
    ).toEqual(["--session-dir", realSessionDir, "--session", realSessionFile]);

    await expect(
      assertBirdSession({ sessionDir: rawSessionDir, target: rawSessionFile }),
    ).resolves.toBeUndefined();
    await expect(
      assertBirdSession({ sessionDir: realSessionDir, target: rawSessionFile }),
    ).resolves.toBeUndefined();

    const rawLink = join(rawSessionDir, "evil-link.jsonl");
    await symlink(foreignFile, rawLink);
    readTracker.watchedPrefixes.push(rawLink);
    await expect(
      assertBirdSession({ sessionDir: rawSessionDir, target: rawLink }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      resolveSessionArgs({
        home: rawHome,
        cwd: rawCwd,
        args: ["--session", rawLink],
      }),
    ).rejects.toThrow(/symlink/i);
    expect(readTracker.foreignReads).toBe(0);
  });

  it("bounds concurrent session enumeration I/O to 64 in-flight opens", async () => {
    const base = await _makeTempDir("bird-sessions-batch-");
    const home = join(base, "home");
    const workCwd = join(base, "work");
    await mkdir(workCwd);
    const sessionDir = join(
      home,
      "agent",
      "sessions",
      encodeSessionCwd(workCwd),
    );
    await mkdir(sessionDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 140 }, (_, index) => {
        return _writeSession({
          dir: sessionDir,
          fileName: `2026-12-18_s${index}.jsonl`,
          id: `s-${index}`,
          cwd: workCwd,
        });
      }),
    );

    readTracker.activeOpens = 0;
    readTracker.maxConcurrentOpens = 0;
    await resolveSessionArgs({ home, cwd: workCwd, args: ["-c"] });
    expect(readTracker.maxConcurrentOpens).toBeLessThanOrEqual(64);
  });
});
