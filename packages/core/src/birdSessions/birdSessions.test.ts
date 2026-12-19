import {
  lstat,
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

import { assertBirdSession } from "../index.ts";
import { resolvePinnedPi } from "../pinnedPi/pinnedPi.ts";
import {
  createPrivateLaunch,
  readPrivateConfigDir,
} from "../privateLaunch/privateLaunch.ts";
import { encodeSessionCwd, resolveSessionArgs } from "./birdSessions.ts";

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

describe("birdSessions", () => {
  it("keeps same-bird history across replacement", async () => {
    const base = await _makeTempDir("bird-sessions-");
    const home = join(base, "home");
    const workCwd = join(base, "work");
    const foreignDir = join(base, "foreign");
    const prefixLookalikeRoot = join(home, "agent", "sessions-evil");
    await mkdir(home, { mode: 0o700 });
    await mkdir(workCwd);
    await mkdir(foreignDir);
    await mkdir(prefixLookalikeRoot, { recursive: true });

    // Exact pi 1.8.0 encoding for /work/a:b.
    const encodedArgs = await resolveSessionArgs({
      home,
      cwd: "/work/a:b",
      args: [],
    });
    expect(encodedArgs[0]).toBe("--session-dir");
    const dir = encodedArgs[1];
    expect(dir).toBe(join(home, "agent/sessions/--work-a-b--"));
    expect(encodedArgs).toEqual(["--session-dir", dir]);
    expect(encodeSessionCwd("/work/a:b")).toBe("--work-a-b--");
    expect(encodeSessionCwd("/work\\a:b")).toBe("--work-a-b--");

    const sessionDir = join(
      home,
      "agent",
      "sessions",
      encodeSessionCwd(workCwd),
    );
    const lookalikeCwdDir = `${sessionDir}evil`;
    const sessionOne = await _writeSession({
      dir: sessionDir,
      fileName: "2026-12-18_alpha-1111.jsonl",
      id: "alpha-1111",
      cwd: workCwd,
    });
    await _writeSession({
      dir: sessionDir,
      fileName: "2026-12-18_alpha-2222.jsonl",
      id: "alpha-2222",
      cwd: workCwd,
    });
    const sessionBeta = await _writeSession({
      dir: sessionDir,
      fileName: "2026-12-18_beta-9999.jsonl",
      id: "beta-9999",
      cwd: workCwd,
    });
    const lookalikeCwdSession = await _writeSession({
      dir: lookalikeCwdDir,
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

    // Valid same-bird selection by path, unique prefix, and exact ID.
    await expect(
      assertBirdSession({ sessionDir, target: sessionOne }),
    ).resolves.toBeUndefined();

    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", "beta"],
      }),
    ).toEqual(["--session-dir", sessionDir, "--session", sessionBeta]);

    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--fork", "alpha-1111"],
      }),
    ).toEqual(["--session-dir", sessionDir, "--fork", sessionOne]);

    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--export", sessionOne, "out.html"],
      }),
    ).toEqual([
      "--session-dir",
      sessionDir,
      "--export",
      sessionOne,
      "out.html",
    ]);

    // Deliberate --no-session is preserved without injecting --session-dir.
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--no-session", "-p", "hi"],
      }),
    ).toEqual(["--no-session", "-p", "hi"]);

    // Valid --session-id, continue, and resume preserve flags and do not auto-resume.
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session-id", "fresh-id-1"],
      }),
    ).toEqual(["--session-dir", sessionDir, "--session-id", "fresh-id-1"]);

    expect(
      await resolveSessionArgs({ home, cwd: workCwd, args: ["-c"] }),
    ).toEqual(["--session-dir", sessionDir, "-c"]);

    expect(
      await resolveSessionArgs({ home, cwd: workCwd, args: ["-r"] }),
    ).toEqual(["--session-dir", sessionDir, "-r"]);

    // Traversal, prefix lookalikes, and foreign absolute paths are rejected.
    await expect(
      assertBirdSession({ sessionDir, target: foreignSession }),
    ).rejects.toThrow();
    await expect(
      assertBirdSession({ sessionDir, target: lookalikeCwdSession }),
    ).rejects.toThrow();
    await expect(
      assertBirdSession({
        sessionDir,
        target: `${sessionDir}/../${encodeSessionCwd(workCwd)}/2026-12-18_alpha-1111.jsonl`,
      }),
    ).rejects.toThrow();
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", foreignSession],
      }),
    ).rejects.toThrow();
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", lookalikeRootSession],
      }),
    ).rejects.toThrow();
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--export", foreignSession],
      }),
    ).rejects.toThrow();
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", "../../../etc/passwd"],
      }),
    ).rejects.toThrow();

    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--name", "--", "--session", foreignSession],
      }),
    ).rejects.toThrow();
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--", "--session", foreignSession],
      }),
    ).toEqual(["--session-dir", sessionDir, "--", "--session", foreignSession]);

    // Ambiguous IDs and invalid session IDs are rejected.
    await expect(
      resolveSessionArgs({ home, cwd: workCwd, args: ["--session", "alpha"] }),
    ).rejects.toThrow(/ambiguous/i);
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session-id", "-bad"],
      }),
    ).rejects.toThrow(/session id/i);
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session-id", "bad/id"],
      }),
    ).rejects.toThrow(/session id/i);
    await expect(
      resolveSessionArgs({ home, cwd: workCwd, args: ["--session", ".."] }),
    ).rejects.toThrow();
    await expect(
      resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session-dir", sessionDir],
      }),
    ).rejects.toThrow(/session-dir/i);

    // Linked files and dangling links inside sessionDir fail before reading target.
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

    // Linked sessions directory and linked subdirectory fail before reading target.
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

    // Nonexistent fresh home returns encoded --session-dir without creating directories.
    const freshHome = join(base, "fresh-home");
    expect(
      await resolveSessionArgs({ home: freshHome, cwd: workCwd, args: [] }),
    ).toEqual([
      "--session-dir",
      join(freshHome, "agent", "sessions", encodeSessionCwd(workCwd)),
    ]);
    await expect(lstat(freshHome)).rejects.toThrow();

    // Same-bird session in another project directory is accepted when valid.
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", lookalikeCwdSession],
      }),
    ).toEqual(["--session-dir", sessionDir, "--session", lookalikeCwdSession]);

    expect(readTracker.foreignReads).toBe(0);
  });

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
