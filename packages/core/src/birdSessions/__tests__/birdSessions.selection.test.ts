import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

async function _createSelectionFixture() {
  const base = await _makeTempDir("bird-sessions-sel-");
  const home = join(base, "home");
  const workCwd = join(base, "work");
  await mkdir(home, { mode: 0o700 });
  await mkdir(workCwd);
  const sessionDir = join(home, "agent", "sessions", encodeSessionCwd(workCwd));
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
    dir: `${sessionDir}evil`,
    fileName: "2026-12-18_other.jsonl",
    id: "other-1",
    cwd: workCwd,
  });
  return {
    base,
    home,
    workCwd,
    sessionDir,
    sessionOne,
    sessionBeta,
    lookalikeCwdSession,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("birdSessions selection", () => {
  it("encodes session cwd and handles fresh homes without creating dirs", async () => {
    const base = await _makeTempDir("bird-sessions-enc-");
    const home = join(base, "home");
    const workCwd = join(base, "work");
    await mkdir(home, { mode: 0o700 });
    await mkdir(workCwd);

    // Exact pi 1.8.0 encoding for /work/a:b.
    const encodedArgs = await resolveSessionArgs({
      home,
      cwd: "/work/a:b",
      args: [],
    });
    const expectedDir = join(home, "agent/sessions/--work-a-b--");
    expect(encodedArgs).toEqual(["--session-dir", expectedDir]);
    expect(encodeSessionCwd("/work/a:b")).toBe("--work-a-b--");
    expect(encodeSessionCwd("/work\\a:b")).toBe("--work-a-b--");

    // Nonexistent fresh home returns encoded --session-dir without creating
    // directories.
    const freshHome = join(base, "fresh-home");
    expect(
      await resolveSessionArgs({ home: freshHome, cwd: workCwd, args: [] }),
    ).toEqual([
      "--session-dir",
      join(freshHome, "agent", "sessions", encodeSessionCwd(workCwd)),
    ]);
    await expect(lstat(freshHome)).rejects.toThrow();
  });

  it("resolves valid same-bird sessions by path, prefix, ID, and export", async () => {
    const {
      home,
      workCwd,
      sessionDir,
      sessionOne,
      sessionBeta,
      lookalikeCwdSession,
    } = await _createSelectionFixture();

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

    // Same-bird session in another project directory is accepted when valid.
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--session", lookalikeCwdSession],
      }),
    ).toEqual(["--session-dir", sessionDir, "--session", lookalikeCwdSession]);
  });

  it("preserves --no-session, --session-id, continue, resume, and --", async () => {
    const { base, home, workCwd, sessionDir } = await _createSelectionFixture();
    const foreignSession = join(base, "foreign.jsonl");

    // Deliberate --no-session is preserved without injecting --session-dir.
    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--no-session", "-p", "hi"],
      }),
    ).toEqual(["--no-session", "-p", "hi"]);

    // Valid --session-id, continue, and resume preserve flags without
    // auto-resuming.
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

    expect(
      await resolveSessionArgs({
        home,
        cwd: workCwd,
        args: ["--", "--session", foreignSession],
      }),
    ).toEqual(["--session-dir", sessionDir, "--", "--session", foreignSession]);
  });

  it("rejects ambiguous IDs, invalid session IDs, and --session-dir", async () => {
    const { home, workCwd, sessionDir } = await _createSelectionFixture();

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
  });
});
