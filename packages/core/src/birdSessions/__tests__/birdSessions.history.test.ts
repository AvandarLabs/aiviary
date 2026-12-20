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
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const recordIfWatched = (target: unknown): void => {
    const asString = typeof target === "string" ? target : String(target);
    const isWatched = readTracker.watchedPrefixes.some((prefix) => {
      return asString === prefix || asString.startsWith(`${prefix}/`);
    });
    if (isWatched) {
      readTracker.foreignReads += 1;
    }
  };
  return {
    ...actual,
    open: (async (
      path: Parameters<typeof actual.open>[0],
      ...rest: unknown[]
    ) => {
      recordIfWatched(path);
      return (actual.open as (...args: unknown[]) => Promise<unknown>)(
        path,
        ...rest,
      );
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

async function _createIsolationFixture() {
  const base = await _makeTempDir("bird-sessions-iso-");
  const home = join(base, "home");
  const workCwd = join(base, "work");
  const foreignDir = join(base, "foreign");
  const prefixLookalikeRoot = join(home, "agent", "sessions-evil");
  await mkdir(home, { mode: 0o700 });
  await mkdir(workCwd);
  await mkdir(foreignDir);
  await mkdir(prefixLookalikeRoot, { recursive: true });

  const sessionDir = join(home, "agent", "sessions", encodeSessionCwd(workCwd));
  await _writeSession({
    dir: sessionDir,
    fileName: "2026-12-18_alpha-1111.jsonl",
    id: "alpha-1111",
    cwd: workCwd,
  });
  const lookalikeCwdSession = await _writeSession({
    dir: `${sessionDir}evil`,
    fileName: "2026-12-18_other.jsonl",
    id: "other-1",
    cwd: workCwd,
  });
  const foreignSession = await _writeSession({
    dir: foreignDir,
    fileName: "foreign.jsonl",
    id: "foreign-1",
    cwd: workCwd,
  });
  const lookalikeRootSession = await _writeSession({
    dir: prefixLookalikeRoot,
    fileName: "evil.jsonl",
    id: "evil-1",
    cwd: workCwd,
  });
  readTracker.watchedPrefixes = [foreignDir, prefixLookalikeRoot];
  return {
    base,
    home,
    workCwd,
    foreignDir,
    sessionDir,
    lookalikeCwdSession,
    foreignSession,
    lookalikeRootSession,
  };
}

beforeEach(() => {
  readTracker.watchedPrefixes = [];
  readTracker.foreignReads = 0;
});

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("birdSessions history isolation", () => {
  it("rejects traversal, prefix lookalikes, and foreign paths without reads", async () => {
    const {
      home,
      workCwd,
      sessionDir,
      lookalikeCwdSession,
      foreignSession,
      lookalikeRootSession,
    } = await _createIsolationFixture();

    const traversalTarget = `${sessionDir}/../${encodeSessionCwd(workCwd)}/2026-12-18_alpha-1111.jsonl`;
    await expect(
      assertBirdSession({ sessionDir, target: foreignSession }),
    ).rejects.toThrow();
    await expect(
      assertBirdSession({ sessionDir, target: lookalikeCwdSession }),
    ).rejects.toThrow();
    await expect(
      assertBirdSession({ sessionDir, target: traversalTarget }),
    ).rejects.toThrow();

    const badArgLists = [
      ["--session", foreignSession],
      ["--session", lookalikeRootSession],
      ["--export", foreignSession],
      ["--session", "../../../etc/passwd"],
      ["--name", "--", "--session", foreignSession],
    ];
    for (const args of badArgLists) {
      await expect(
        resolveSessionArgs({ home, cwd: workCwd, args }),
      ).rejects.toThrow();
    }
    expect(readTracker.foreignReads).toBe(0);
  });

  it("rejects linked and dangling files inside sessionDir before reading", async () => {
    const { home, workCwd, foreignDir, sessionDir, foreignSession } =
      await _createIsolationFixture();

    // Linked files and dangling links inside sessionDir fail before reading
    // target.
    const linkedFile = join(sessionDir, "linked.jsonl");
    await symlink(foreignSession, linkedFile);
    readTracker.watchedPrefixes.push(linkedFile);
    await expect(
      assertBirdSession({ sessionDir, target: linkedFile }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", linkedFile],
      }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      resolveSessionArgs({ home, cwd: workCwd, args: ["-c"] }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      resolveSessionArgs({ home, cwd: workCwd, args: ["-r"] }),
    ).rejects.toThrow(/symlink/i);
    await rm(linkedFile);

    const danglingLink = join(sessionDir, "dangling.jsonl");
    await symlink(join(foreignDir, "missing.jsonl"), danglingLink);
    await expect(
      assertBirdSession({ sessionDir, target: danglingLink }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      resolveSessionArgs({ home, cwd: workCwd, args: ["-c"] }),
    ).rejects.toThrow(/symlink/i);
    await rm(danglingLink);
    expect(readTracker.foreignReads).toBe(0);
  });

  it("rejects linked subdirectories, sessions dirs, and homes before reading", async () => {
    const { base, workCwd, foreignDir, sessionDir } =
      await _createIsolationFixture();

    // Linked sessions directory and linked subdirectory fail before reading
    // target.
    const linkedSubdir = join(sessionDir, "sub-link");
    await symlink(foreignDir, linkedSubdir);
    await expect(
      assertBirdSession({
        sessionDir,
        target: join(linkedSubdir, "foreign.jsonl"),
      }),
    ).rejects.toThrow(/symlink/i);
    await rm(linkedSubdir);

    const linkedHome = join(base, "linked-home");
    await mkdir(join(linkedHome, "agent"), { recursive: true });
    await symlink(foreignDir, join(linkedHome, "agent", "sessions"));
    await expect(
      resolveSessionArgs({ home: linkedHome, cwd: workCwd, args: ["-c"] }),
    ).rejects.toThrow(/symlink/i);

    const danglingHome = join(base, "dangling-home");
    await symlink("/nonexistent/home", danglingHome);
    await expect(
      resolveSessionArgs({ home: danglingHome, cwd: workCwd, args: [] }),
    ).rejects.toThrow(/symlink/i);
    expect(readTracker.foreignReads).toBe(0);
  });
});
