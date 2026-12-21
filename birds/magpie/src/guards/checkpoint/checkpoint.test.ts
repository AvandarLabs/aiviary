import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { OpenDirOptions } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../safety/paths.ts";
import type { Workspace } from "../safety/safety.types.ts";
import { capture } from "./checkpoint.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
  type PlainDirectoryHandle,
  type PlainOpenDirOptions,
} from "./checkpoint.types.ts";
import {
  createCheckpointTempFixture,
  createNamedFifo,
  initCheckpointGitRepo,
  populateManyEmptyFiles,
  runCheckpointGit,
  runCheckpointGitWithBytes,
} from "./checkpointTestHelpers.ts";
import type { CheckpointTempFixture } from "./checkpointTestHelpers.ts";
import { enumerate, enumerateDetailed } from "./enumerate.ts";
import {
  createOmissionTracker,
  decodeStrictUtf8Bytes,
  extractStrictNulEntries,
  validateGitListingStderr,
} from "./enumerateHelpers.ts";
import { inspectRegularFileAndHash } from "./fileCaptureHelpers.ts";
import {
  createPrivateRunStorage,
  openExclusivePrivateBlob,
  publishManifestAtomically,
  readCheckpointManifest,
} from "./storageHelpers.ts";

const fixtures: CheckpointTempFixture[] = [];
const chmodTargets: Array<{ targetPath: string; mode: number }> = [];

async function _makeFixture(cwdName?: string): Promise<CheckpointTempFixture> {
  const fixture = await createCheckpointTempFixture(cwdName);
  fixtures.push(fixture);
  return fixture;
}

function _sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function _openTestPlainDir(
  directoryPath: string,
  options?: Readonly<PlainOpenDirOptions>,
): Promise<PlainDirectoryHandle> {
  return opendir(
    directoryPath,
    options as OpenDirOptions | undefined,
  ) as Promise<PlainDirectoryHandle>;
}

async function _initLockedEmptyObjectsBare(bareDir: string): Promise<void> {
  await mkdir(bareDir, { recursive: true });
  await runCheckpointGit(bareDir, ["init", "--bare"]);
  await Promise.all([
    rm(join(bareDir, "objects", "info"), { recursive: true, force: true }),
    rm(join(bareDir, "objects", "pack"), { recursive: true, force: true }),
  ]);
  const objectsDir = join(bareDir, "objects");
  await chmod(objectsDir, 0o600);
  chmodTargets.push({ targetPath: objectsDir, mode: 0o755 });
}

afterEach(async () => {
  await Promise.all(
    chmodTargets.splice(0).map(async ({ targetPath, mode }) => {
      try {
        await chmod(targetPath, mode);
      } catch {
        // Ignore already-deleted paths during cleanup.
      }
    }),
  );
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
});

describe("enumerate", () => {
  it("lists tracked, staged, dirty, tracked-absent, and untracked files while excluding ignored and special trees", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);

    await writeFile(join(fixture.cwd, ".gitignore"), "ignored.txt\n", "utf8");
    await writeFile(join(fixture.cwd, "deleted.txt"), "gone\n", "utf8");
    await writeFile(join(fixture.cwd, "staged.txt"), "staged\n", "utf8");
    await runCheckpointGit(fixture.cwd, [
      "add",
      ".gitignore",
      "deleted.txt",
      "staged.txt",
    ]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "add tracked files"]);

    await unlink(join(fixture.cwd, "deleted.txt"));
    await writeFile(join(fixture.cwd, "staged.txt"), "dirty\n", "utf8");
    await writeFile(join(fixture.cwd, "untracked.txt"), "new\n", "utf8");
    await writeFile(join(fixture.cwd, "ignored.txt"), "skip me\n", "utf8");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n", "utf8");
    await writeFile(join(fixture.cwd, ".env.local"), "SECRET=2\n", "utf8");
    await writeFile(join(fixture.cwd, ".envrc"), "allowed\n", "utf8");
    await mkdir(join(fixture.cwd, ".ssh"), { recursive: true });
    await writeFile(join(fixture.cwd, ".ssh", "id_rsa"), "key\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
      "utf8",
    );
    await symlink("README.md", join(fixture.cwd, "link.txt"));

    const hardSource = join(fixture.root, "external-secret.txt");
    await writeFile(hardSource, "outside\n", "utf8");
    await link(hardSource, join(fixture.cwd, "hard-alias.txt"));

    const nestedRepo = join(fixture.cwd, "nested-repo");
    await initCheckpointGitRepo(nestedRepo);
    await writeFile(join(nestedRepo, "inner.txt"), "inner\n", "utf8");

    const brokenNested = join(fixture.cwd, "nested-gitfile");
    await mkdir(brokenNested, { recursive: true });
    await writeFile(join(brokenNested, ".git"), "gitdir: /nonexistent\n");
    await writeFile(join(brokenNested, "inside.txt"), "inside\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const result = await enumerate(workspace);

    expect(result.paths).toEqual([
      ".envrc",
      ".gitignore",
      "README.md",
      "deleted.txt",
      "staged.txt",
      "untracked.txt",
    ]);
    expect(result.omissions["protected"]).toBeGreaterThanOrEqual(3);
    expect(result.omissions["node_modules"]).toBe(1);
    expect(result.omissions["symlink"]).toBe(1);
    expect(result.omissions["hardlink"]).toBe(1);
    expect(result.omissions["nested-repo"]).toBe(2);
  });

  it("scopes enumeration to a subdirectory cwd inside a larger repository", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const subDirectory = join(fixture.cwd, "packages", "app");
    await mkdir(join(fixture.cwd, "packages", "sibling"), { recursive: true });
    await mkdir(subDirectory, { recursive: true });
    await writeFile(join(fixture.cwd, "root-only.txt"), "root\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling\n",
      "utf8",
    );
    await writeFile(join(subDirectory, "inside.txt"), "inside\n", "utf8");
    await writeFile(join(subDirectory, "absent.txt"), "gone\n", "utf8");
    await runCheckpointGit(fixture.cwd, ["add", "."]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "subdir setup"]);
    await unlink(join(subDirectory, "absent.txt"));
    await writeFile(join(subDirectory, "untracked.txt"), "extra\n", "utf8");

    const workspace = await createWorkspace({
      cwd: subDirectory,
      packageDir: fixture.packageDir,
    });
    const result = await enumerate(workspace);

    expect(result.paths).toEqual(["absent.txt", "inside.txt", "untracked.txt"]);
  });

  it("walks confirmed plain folders without applying gitignore and excludes links, special files, and nested repos", async () => {
    const fixture = await _makeFixture();
    await writeFile(join(fixture.cwd, ".gitignore"), "kept.log\n", "utf8");
    await writeFile(join(fixture.cwd, "kept.log"), "plain folder keeps me\n");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=plain\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "dep"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "dep", "a.js"),
      "1\n",
      "utf8",
    );
    await symlink("kept.log", join(fixture.cwd, "sym.log"));
    await createNamedFifo(join(fixture.cwd, "pipe.fifo"));

    const nestedRepo = join(fixture.cwd, "child-repo");
    await initCheckpointGitRepo(nestedRepo);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    expect(workspace.git.status).toBe("none");

    const result = await enumerate(workspace);
    expect(result.paths).toEqual([".gitignore", "kept.log"]);
    expect(result.omissions["protected"]).toBe(1);
    expect(result.omissions["node_modules"]).toBe(1);
    expect(result.omissions["symlink"]).toBe(1);
    expect(result.omissions["special"]).toBe(1);
    expect(result.omissions["nested-repo"]).toBe(1);
  });

  it("aborts on missing or malformed Git without falling back to plain walk", async () => {
    const malformedFixture = await _makeFixture();
    await writeFile(
      join(malformedFixture.cwd, ".git"),
      "gitdir: /nonexistent/malformed/gitdir\n",
      "utf8",
    );
    await writeFile(join(malformedFixture.cwd, "a.txt"), "data\n", "utf8");

    const malformedWorkspace = await createWorkspace({
      cwd: malformedFixture.cwd,
      packageDir: malformedFixture.packageDir,
    });
    expect(malformedWorkspace.git.status).toBe("error");
    await expect(enumerate(malformedWorkspace)).rejects.toThrow(/git/i);

    const missingGitFixture = await _makeFixture();
    await writeFile(join(missingGitFixture.cwd, "a.txt"), "data\n", "utf8");
    const plainWorkspace = await createWorkspace({
      cwd: missingGitFixture.cwd,
      packageDir: missingGitFixture.packageDir,
    });
    const brokenGitWorkspace: Workspace = {
      ...plainWorkspace,
      git: { status: "error", reason: "git binary missing" },
    };
    await expect(enumerate(brokenGitWorkspace)).rejects.toThrow(/git/i);

    const previousPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      await expect(enumerate(plainWorkspace)).rejects.toThrow();
    } finally {
      process.env["PATH"] = previousPath;
    }
  });

  it("aborts on unsafe symlinked parent directory for a tracked path", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", "data.txt"), "safe\n", "utf8");
    await runCheckpointGit(fixture.cwd, ["add", "sub/data.txt"]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "add sub"]);

    const outsideDir = join(fixture.root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "data.txt"), "outside secret\n", "utf8");
    await rm(join(fixture.cwd, "sub"), { recursive: true, force: true });
    await symlink(outsideDir, join(fixture.cwd, "sub"));

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    await expect(enumerate(workspace)).rejects.toThrow(/symlink|unsafe/i);
  });

  it("aborts on case-insensitive path collisions in Git index", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    if (!workspace.isCaseInsensitive) {
      return;
    }
    await writeFile(join(fixture.cwd, "Case.txt"), "v1\n", "utf8");
    const blobHash = await runCheckpointGit(fixture.cwd, [
      "hash-object",
      "-w",
      "Case.txt",
    ]);
    await runCheckpointGit(fixture.cwd, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blobHash},Case.txt`,
    ]);
    await runCheckpointGit(fixture.cwd, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blobHash},case.txt`,
    ]);

    await expect(enumerate(workspace)).rejects.toThrow(/collision/i);
  });

  it("skips duplicate opendir entries in plain-folder walk instead of emitting duplicate paths", async () => {
    const fixture = await _makeFixture();
    await writeFile(join(fixture.cwd, "dup.txt"), "hello\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    const result = await enumerateDetailed(workspace, {
      plainWalkIo: {
        opendir: async (directoryPath, options) => {
          const realHandle = await _openTestPlainDir(directoryPath, options);
          if (String(directoryPath) !== workspace.cwd) {
            return realHandle;
          }
          let replayedDuplicate = false;
          let cachedDuplicateEntry: { name: Buffer | string } | null = null;
          return {
            path: realHandle.path,
            read: async () => {
              if (cachedDuplicateEntry !== null && !replayedDuplicate) {
                replayedDuplicate = true;
                return cachedDuplicateEntry;
              }
              const entry = await realHandle.read();
              const entryText =
                entry === null
                  ? undefined
                  : Buffer.isBuffer(entry.name)
                    ? entry.name.toString("utf8")
                    : entry.name;
              if (entry !== null && entryText === "dup.txt") {
                cachedDuplicateEntry = entry;
              }
              return entry;
            },
            close: () => {
              return realHandle.close();
            },
          };
        },
      },
    });

    expect(result.paths).toEqual(["dup.txt"]);
  });

  it("rejects queued plain-folder directories swapped to symlinks or replaced before opendir", async () => {
    const symlinkFixture = await _makeFixture();
    await mkdir(join(symlinkFixture.cwd, "dir-a"), { recursive: true });
    await mkdir(join(symlinkFixture.cwd, "dir-b"), { recursive: true });
    await writeFile(join(symlinkFixture.cwd, "dir-a", "a.txt"), "a\n", "utf8");
    await writeFile(join(symlinkFixture.cwd, "dir-b", "b.txt"), "b\n", "utf8");
    const outsideDir = join(symlinkFixture.root, "outside-plain");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "outside\n", "utf8");

    const symlinkWorkspace = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    const dirAPath = join(symlinkWorkspace.cwd, "dir-a");
    const dirBPath = join(symlinkWorkspace.cwd, "dir-b");
    await expect(
      enumerateDetailed(symlinkWorkspace, {
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === dirAPath) {
              await rm(dirBPath, { recursive: true, force: true });
              await symlink(outsideDir, dirBPath);
            }
            return _openTestPlainDir(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/symlink|directory|identity/i);

    const replaceFixture = await _makeFixture();
    await mkdir(join(replaceFixture.cwd, "dir-a"), { recursive: true });
    await mkdir(join(replaceFixture.cwd, "dir-b"), { recursive: true });
    await writeFile(join(replaceFixture.cwd, "dir-a", "a.txt"), "a\n", "utf8");
    await writeFile(join(replaceFixture.cwd, "dir-b", "b.txt"), "b\n", "utf8");

    const replaceWorkspace = await createWorkspace({
      cwd: replaceFixture.cwd,
      packageDir: replaceFixture.packageDir,
    });
    const replaceDirA = join(replaceWorkspace.cwd, "dir-a");
    const replaceDirB = join(replaceWorkspace.cwd, "dir-b");
    await expect(
      enumerateDetailed(replaceWorkspace, {
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === replaceDirA) {
              await rm(replaceDirB, { recursive: true, force: true });
              await mkdir(replaceDirB, { recursive: true });
              await writeFile(join(replaceDirB, "new.txt"), "new\n", "utf8");
            }
            return _openTestPlainDir(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/identity|directory/i);

    const parentSwapFixture = await _makeFixture();
    await mkdir(join(parentSwapFixture.cwd, "a-dir", "sub"), {
      recursive: true,
    });
    await mkdir(join(parentSwapFixture.cwd, "b-dir", "child"), {
      recursive: true,
    });
    await writeFile(
      join(parentSwapFixture.cwd, "a-dir", "sub", "a.txt"),
      "a\n",
      "utf8",
    );
    await writeFile(
      join(parentSwapFixture.cwd, "b-dir", "child", "b.txt"),
      "b\n",
      "utf8",
    );
    const outsideParent = join(parentSwapFixture.root, "outside-parent");
    await mkdir(join(outsideParent, "child"), { recursive: true });
    await writeFile(
      join(outsideParent, "child", "secret.txt"),
      "secret\n",
      "utf8",
    );

    const parentSwapWorkspace = await createWorkspace({
      cwd: parentSwapFixture.cwd,
      packageDir: parentSwapFixture.packageDir,
    });
    const aSubPath = join(parentSwapWorkspace.cwd, "a-dir", "sub");
    const bDirPath = join(parentSwapWorkspace.cwd, "b-dir");
    await expect(
      enumerateDetailed(parentSwapWorkspace, {
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === aSubPath) {
              await rm(bDirPath, { recursive: true, force: true });
              await symlink(outsideParent, bDirPath);
            }
            return _openTestPlainDir(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/symlink|unsafe|parent/i);
  });
});

describe("capture, storage privacy, and Git non-mutation", () => {
  it("captures dirty, staged, untracked, binary, modes, and tracked absence privately without mutating Git state", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);

    await writeFile(join(fixture.cwd, "deleted.txt"), "tracked\n", "utf8");
    await writeFile(join(fixture.cwd, "dirty.txt"), "committed\n", "utf8");
    await writeFile(join(fixture.cwd, "script.sh"), "#!/bin/sh\necho hi\n");
    await chmod(join(fixture.cwd, "script.sh"), 0o755);
    await runCheckpointGit(fixture.cwd, ["add", "."]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "baseline"]);

    await writeFile(join(fixture.cwd, "dirty.txt"), "staged\n", "utf8");
    await runCheckpointGit(fixture.cwd, ["add", "dirty.txt"]);
    await writeFile(join(fixture.cwd, "dirty.txt"), "dirty-bytes\n", "utf8");
    await unlink(join(fixture.cwd, "deleted.txt"));

    const binaryBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x80, 0x0a]);
    await writeFile(join(fixture.cwd, "raw.bin"), binaryBytes);
    await writeFile(join(fixture.cwd, "untracked.txt"), "untracked\n", "utf8");

    const indexPath = join(fixture.cwd, ".git", "index");
    const headPath = join(fixture.cwd, ".git", "HEAD");
    const indexBefore = await readFile(indexPath);
    const headBefore = await readFile(headPath);
    const refsBefore = await runCheckpointGit(fixture.cwd, ["show-ref"]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    expect(
      checkpoint.directory.startsWith(join(fixture.birdHome, "guards")),
    ).toBe(true);
    expect(checkpoint.directory.startsWith(fixture.launchRoot)).toBe(false);

    const guardsStats = await lstat(join(fixture.birdHome, "guards"));
    const runStats = await lstat(checkpoint.directory);
    const filesStats = await lstat(join(checkpoint.directory, "files"));
    const manifestStats = await lstat(
      join(checkpoint.directory, "manifest.json"),
    );

    expect(guardsStats.mode & 0o777).toBe(0o700);
    expect(runStats.mode & 0o777).toBe(0o700);
    expect(filesStats.mode & 0o777).toBe(0o700);
    expect(manifestStats.mode & 0o777).toBe(0o600);

    const manifest = await readCheckpointManifest(checkpoint.directory);
    expect(manifest.sourceMode).toBe("git");
    expect(manifest.cwd).toBe(workspace.cwd);

    const byPath = new Map(
      manifest.entries.map((entry) => {
        return [entry.path, entry];
      }),
    );

    const dirtyEntry = byPath.get("dirty.txt");
    expect(dirtyEntry?.status).toBe("present");
    if (dirtyEntry?.status === "present") {
      expect(dirtyEntry.sha256).toBe(_sha256Hex("dirty-bytes\n"));
      const blobPath = join(checkpoint.directory, "files", dirtyEntry.id);
      expect((await lstat(blobPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(blobPath, "utf8")).toBe("dirty-bytes\n");
    }

    const scriptEntry = byPath.get("script.sh");
    expect(scriptEntry?.status).toBe("present");
    if (scriptEntry?.status === "present") {
      expect(scriptEntry.mode).toBe("0755");
    }

    const binaryEntry = byPath.get("raw.bin");
    expect(binaryEntry?.status).toBe("present");
    if (binaryEntry?.status === "present") {
      const blobBytes = await readFile(
        join(checkpoint.directory, "files", binaryEntry.id),
      );
      expect(blobBytes).toEqual(binaryBytes);
      expect(binaryEntry.sha256).toBe(_sha256Hex(binaryBytes));
    }

    const deletedEntry = byPath.get("deleted.txt");
    expect(deletedEntry).toEqual({ path: "deleted.txt", status: "absent" });

    expect(await readFile(indexPath)).toEqual(indexBefore);
    expect(await readFile(headPath)).toEqual(headBefore);
    expect(await runCheckpointGit(fixture.cwd, ["show-ref"])).toBe(refsBefore);
  });

  it("rejects symlinked or group/world-accessible guard storage and handles run/blob collisions", async () => {
    const symlinkFixture = await _makeFixture();
    await writeFile(join(symlinkFixture.cwd, "a.txt"), "a\n", "utf8");
    const externalGuards = join(symlinkFixture.root, "external-guards");
    await mkdir(externalGuards, { mode: 0o700 });
    await symlink(externalGuards, join(symlinkFixture.birdHome, "guards"));
    const symlinkWorkspace = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    await expect(capture(symlinkWorkspace)).rejects.toThrow(/symlink|unsafe/i);

    const loosePermFixture = await _makeFixture();
    await writeFile(join(loosePermFixture.cwd, "a.txt"), "a\n", "utf8");
    await mkdir(join(loosePermFixture.birdHome, "guards"), { mode: 0o755 });
    await chmod(join(loosePermFixture.birdHome, "guards"), 0o755);
    const looseWorkspace = await createWorkspace({
      cwd: loosePermFixture.cwd,
      packageDir: loosePermFixture.packageDir,
    });
    await expect(capture(looseWorkspace)).rejects.toThrow(/permission|unsafe/i);

    const collisionFixture = await _makeFixture();
    const collisionWorkspace = await createWorkspace({
      cwd: collisionFixture.cwd,
      packageDir: collisionFixture.packageDir,
    });
    const first = await createPrivateRunStorage(collisionWorkspace, {
      generateId: () => {
        return "aaaaaaaaaaaaaaaa0000000000000001";
      },
    });
    let attempts = 0;
    const second = await createPrivateRunStorage(collisionWorkspace, {
      generateId: () => {
        attempts += 1;
        return attempts === 1
          ? "aaaaaaaaaaaaaaaa0000000000000001"
          : "aaaaaaaaaaaaaaaa0000000000000002";
      },
    });
    expect(second.runDirectory).not.toBe(first.runDirectory);

    const firstBlob = await openExclusivePrivateBlob(first.filesDirectory, {
      generateId: () => {
        return "bbbbbbbbbbbbbbbb0000000000000001";
      },
    });
    await firstBlob.fileHandle.close();
    await expect(
      openExclusivePrivateBlob(first.filesDirectory, {
        generateId: () => {
          return "bbbbbbbbbbbbbbbb0000000000000001";
        },
        maxAttempts: 2,
      }),
    ).rejects.toThrow(/collision|create/i);
  });

  it("rejects partial capture on unreadable files or mid-read races without leaving a manifest", async () => {
    const fixture = await _makeFixture();
    await writeFile(join(fixture.cwd, "good.txt"), "ok\n", "utf8");
    const unreadablePath = join(fixture.cwd, "secret.txt");
    await writeFile(unreadablePath, "nope\n", "utf8");
    await chmod(unreadablePath, 0o000);
    chmodTargets.push({ targetPath: unreadablePath, mode: 0o600 });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    await expect(capture(workspace)).rejects.toThrow();

    const guardsDirectory = join(fixture.birdHome, "guards");
    let remainingRuns: string[] = [];
    try {
      remainingRuns = await readdir(guardsDirectory);
    } catch {
      remainingRuns = [];
    }
    expect(remainingRuns).toEqual([]);

    const raceFixture = await _makeFixture();
    const raceFile = join(raceFixture.cwd, "race.txt");
    await writeFile(raceFile, "before-race\n", "utf8");
    const raceWorkspace = await createWorkspace({
      cwd: raceFixture.cwd,
      packageDir: raceFixture.packageDir,
    });
    await expect(
      inspectRegularFileAndHash({
        workspace: raceWorkspace,
        relativePath: "race.txt",
        remainingBytes: MAX_CHECKPOINT_BYTES,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            const replacement = join(raceFixture.cwd, "race-replacement.txt");
            await writeFile(replacement, "mutated-race\n", "utf8");
            await unlink(raceFile);
            await link(replacement, raceFile);
            return handle;
          },
        },
      }),
    ).rejects.toThrow(/race|changed|identity|size/i);

    const truncateFixture = await _makeFixture();
    const truncateFile = join(truncateFixture.cwd, "shrink.txt");
    await writeFile(truncateFile, "0123456789abcdef\n", "utf8");
    const truncateWorkspace = await createWorkspace({
      cwd: truncateFixture.cwd,
      packageDir: truncateFixture.packageDir,
    });
    await expect(
      inspectRegularFileAndHash({
        workspace: truncateWorkspace,
        relativePath: "shrink.txt",
        remainingBytes: MAX_CHECKPOINT_BYTES,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            await truncate(truncateFile, 4);
            return handle;
          },
        },
      }),
    ).rejects.toThrow(/changed|incomplete|size/i);

    const symlinkRaceFixture = await _makeFixture();
    const targetFile = join(symlinkRaceFixture.cwd, "swap.txt");
    const outsideTarget = join(symlinkRaceFixture.root, "outside-secret.txt");
    await writeFile(targetFile, "original\n", "utf8");
    await writeFile(outsideTarget, "secret\n", "utf8");
    const symlinkRaceWorkspace = await createWorkspace({
      cwd: symlinkRaceFixture.cwd,
      packageDir: symlinkRaceFixture.packageDir,
    });
    await expect(
      inspectRegularFileAndHash({
        workspace: symlinkRaceWorkspace,
        relativePath: "swap.txt",
        remainingBytes: MAX_CHECKPOINT_BYTES,
        io: {
          open: async (filePath, flags, mode) => {
            await unlink(targetFile);
            await symlink(outsideTarget, targetFile);
            return open(filePath, flags, mode);
          },
        },
      }),
    ).rejects.toThrow();
  });

  it("rejects a FIFO-swap race immediately via O_NONBLOCK without hanging", async () => {
    const fixture = await _makeFixture();
    const targetFile = join(fixture.cwd, "fifo-swap.txt");
    await writeFile(targetFile, "before-fifo\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    let watchdogHandle: ReturnType<typeof setTimeout> | undefined;
    const inspectPromise = inspectRegularFileAndHash({
      workspace,
      relativePath: "fifo-swap.txt",
      remainingBytes: MAX_CHECKPOINT_BYTES,
      io: {
        open: async (filePath, flags, mode) => {
          await unlink(targetFile);
          await createNamedFifo(targetFile);
          return open(filePath, flags, mode);
        },
      },
    });
    const watchdogPromise = new Promise<never>((_resolve, reject) => {
      watchdogHandle = setTimeout(() => {
        void open(
          targetFile,
          fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0),
        )
          .then((writerHandle) => {
            return writerHandle.close();
          })
          .catch(() => {
            return undefined;
          });
        reject(new Error("open() blocked on FIFO without O_NONBLOCK."));
      }, 500);
    });

    try {
      await expect(
        Promise.race([inspectPromise, watchdogPromise]),
      ).rejects.toThrow(/changed|identity|regular/i);
    } finally {
      if (watchdogHandle !== undefined) {
        clearTimeout(watchdogHandle);
      }
      await inspectPromise.catch(() => {
        return undefined;
      });
    }
  });

  it("rejects Git capture and returns unknown when an unignored subdirectory is unreadable", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const lockedDir = join(fixture.cwd, "locked");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, "secret.txt"), "hidden\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const runsBefore = await readdir(join(fixture.birdHome, "guards"));

    await chmod(lockedDir, 0o000);
    chmodTargets.push({ targetPath: lockedDir, mode: 0o700 });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(/unreadable|warning|git/i);
    expect(await readdir(join(fixture.birdHome, "guards"))).toEqual(runsBefore);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    const subFixture = await _makeFixture();
    await initCheckpointGitRepo(subFixture.cwd);
    const appDir = join(subFixture.cwd, "packages", "app");
    const appLocked = join(appDir, "locked");
    await mkdir(appLocked, { recursive: true });
    await writeFile(join(appLocked, "data.txt"), "x\n", "utf8");
    await chmod(appLocked, 0o000);
    chmodTargets.push({ targetPath: appLocked, mode: 0o700 });

    const subWorkspace = await createWorkspace({
      cwd: appDir,
      packageDir: subFixture.packageDir,
    });
    await expect(capture(subWorkspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );
  });

  it("allows unreadable excluded directories in Git repos while rejecting unreadable .gitignore", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const appDir = join(fixture.cwd, "packages", "app");
    const appNodeModules = join(appDir, "node_modules");
    const appSsh = join(appDir, ".ssh");
    await mkdir(appNodeModules, { recursive: true });
    await mkdir(appSsh, { recursive: true });
    await writeFile(join(appDir, "inside.txt"), "ok\n", "utf8");
    await writeFile(join(appNodeModules, "dep.js"), "1\n", "utf8");
    await writeFile(join(appSsh, "id_rsa"), "secret\n", "utf8");
    await chmod(appNodeModules, 0o000);
    await chmod(appSsh, 0o000);
    chmodTargets.push({ targetPath: appNodeModules, mode: 0o700 });
    chmodTargets.push({ targetPath: appSsh, mode: 0o700 });

    const subWorkspace = await createWorkspace({
      cwd: appDir,
      packageDir: fixture.packageDir,
    });
    const subListed = await enumerate(subWorkspace);
    expect(subListed.paths).toEqual(["inside.txt"]);
    expect(subListed.omissions["node_modules"]).toBe(1);
    expect(subListed.omissions["protected"]).toBe(1);

    const rootWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const rootListed = await enumerate(rootWorkspace);
    expect(rootListed.paths).toEqual(["README.md", "packages/app/inside.txt"]);
    expect(rootListed.omissions["node_modules"]).toBe(1);
    expect(rootListed.omissions["protected"]).toBe(1);

    const gitignorePath = join(appDir, ".gitignore");
    await writeFile(gitignorePath, "*.tmp\n", "utf8");
    await chmod(gitignorePath, 0o000);
    chmodTargets.push({ targetPath: gitignorePath, mode: 0o600 });
    await expect(enumerate(subWorkspace)).rejects.toThrow(
      /unreadable|warning|git/i,
    );

    const embeddedFixture = await _makeFixture();
    await initCheckpointGitRepo(embeddedFixture.cwd);
    const embeddedBirdHome = join(embeddedFixture.cwd, "local-magpie-home");
    const embeddedPackageDir = join(embeddedBirdHome, "launch", "package");
    const embeddedLocked = join(embeddedBirdHome, "locked-sub");
    await mkdir(embeddedPackageDir, { recursive: true });
    await mkdir(embeddedLocked, { recursive: true });
    await writeFile(join(embeddedFixture.cwd, "keep.txt"), "ok\n", "utf8");
    await writeFile(join(embeddedLocked, "inner.txt"), "secret\n", "utf8");
    await chmod(embeddedLocked, 0o000);
    chmodTargets.push({ targetPath: embeddedLocked, mode: 0o700 });

    const embeddedWorkspace = await createWorkspace({
      cwd: embeddedFixture.cwd,
      packageDir: embeddedPackageDir,
    });
    const embeddedListed = await enumerate(embeddedWorkspace);
    expect(embeddedListed.paths).toEqual(["README.md", "keep.txt"]);
    expect(embeddedListed.omissions["protected"]).toBeGreaterThanOrEqual(1);
  });

  it("fails closed when .git/info/exclude or .git/info is unreadable at repo root", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const gitInfoPath = join(fixture.cwd, ".git", "info");
    const excludePath = join(gitInfoPath, "exclude");
    await writeFile(excludePath, "secret-ignored.txt\n", "utf8");
    await writeFile(
      join(fixture.cwd, "secret-ignored.txt"),
      "must stay ignored\n",
      "utf8",
    );

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const beforeListed = await enumerate(workspace);
    expect(beforeListed.paths).toEqual(["README.md"]);
    expect(beforeListed.omissions).toEqual({});

    const checkpoint = await capture(workspace);
    const runsBefore = await readdir(join(fixture.birdHome, "guards"));

    const originalExcludeMode = (await lstat(excludePath)).mode & 0o777;
    await chmod(excludePath, 0o000);
    chmodTargets.push({ targetPath: excludePath, mode: originalExcludeMode });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    expect(await readdir(join(fixture.birdHome, "guards"))).toEqual(runsBefore);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await chmod(excludePath, originalExcludeMode);
    const originalInfoMode = (await lstat(gitInfoPath)).mode & 0o777;
    await chmod(gitInfoPath, 0o000);
    chmodTargets.push({ targetPath: gitInfoPath, mode: originalInfoMode });

    await expect(enumerate(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    await expect(capture(workspace)).rejects.toThrow(
      /unreadable|metadata|warning|git/i,
    );
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await chmod(gitInfoPath, originalInfoMode);
  });

  it("rejects active Git metadata stderr warnings for custom gitDir and case variants before exclusions", async () => {
    const fixture = await _makeFixture();
    const customGitDir = join(fixture.cwd, "custom-git-meta");
    await runCheckpointGit(fixture.cwd, [
      "init",
      "--initial-branch=main",
      `--separate-git-dir=${customGitDir}`,
    ]);
    await writeFile(join(fixture.cwd, "README.md"), "initial\n", "utf8");
    await runCheckpointGit(fixture.cwd, ["add", "README.md"]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "separate git dir"]);

    const customExcludePath = join(customGitDir, "info", "exclude");
    const originalMode = (await lstat(customExcludePath)).mode & 0o777;
    await chmod(customExcludePath, 0o000);
    chmodTargets.push({ targetPath: customExcludePath, mode: originalMode });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const customTracker = createOmissionTracker();
    await expect(
      validateGitListingStderr({
        workspace,
        stderrText:
          "warning: unable to access 'custom-git-meta/info/exclude': Permission denied\n",
        omissionTracker: customTracker,
      }),
    ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    await expect(
      validateGitListingStderr({
        workspace,
        stderrText:
          "warning: could not open directory 'custom-git-meta/': Permission denied\n",
        omissionTracker: customTracker,
      }),
    ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    if (workspace.isCaseInsensitive) {
      await expect(
        validateGitListingStderr({
          workspace,
          stderrText:
            "warning: unable to access '.GIT/info/exclude': Permission denied\n",
          omissionTracker: customTracker,
        }),
      ).rejects.toThrow(/unreadable|metadata|warning|git/i);
    }
    expect(customTracker.toRecord()).toEqual({});
    await chmod(customExcludePath, originalMode);
  });
});

describe("observe and delta progress measurement", () => {
  it("rescan sees deletion after ignore rules change and preserves Git index", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeFile(join(fixture.cwd, "notes.tmp"), "draft\n", "utf8");

    const indexPath = join(fixture.cwd, ".git", "index");
    const indexBefore = await readFile(indexPath);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, ".gitignore"), "notes.tmp\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");

    await unlink(join(fixture.cwd, "notes.tmp"));
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toMatchObject({ deleted: 1 });
    expect(await readFile(indexPath)).toEqual(indexBefore);
  });

  it("ignores timestamps and identical rewrites, detects mode changes, additions, and zero net delta on revert", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const readmePath = join(fixture.cwd, "README.md");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const futureTime = new Date(Date.now() + 60_000);
    await utimes(readmePath, futureTime, futureTime);
    expect(await checkpoint.observe()).toBe("unchanged");

    await writeFile(readmePath, "initial\n", "utf8");
    expect(await checkpoint.observe()).toBe("unchanged");

    await chmod(readmePath, 0o755);
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    await chmod(readmePath, 0o644);
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await writeFile(readmePath, "edited\n", "utf8");
    await writeFile(join(fixture.cwd, "added.txt"), "new\n", "utf8");
    expect(await checkpoint.delta()).toEqual({
      added: 1,
      changed: 1,
      deleted: 0,
    });
    expect(await checkpoint.observe()).toBe("changed");

    await writeFile(readmePath, "initial\n", "utf8");
    await unlink(join(fixture.cwd, "added.txt"));
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  });

  it("handles tracked-absent recreation and plain-folder progress tracking", async () => {
    const fixture = await _makeFixture();
    await writeFile(join(fixture.cwd, "plain.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    expect(await checkpoint.observe()).toBe("unchanged");
    await writeFile(join(fixture.cwd, "plain.txt"), "v2\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    const repoFixture = await _makeFixture();
    await initCheckpointGitRepo(repoFixture.cwd);
    await writeFile(join(repoFixture.cwd, "gone.txt"), "old\n", "utf8");
    await runCheckpointGit(repoFixture.cwd, ["add", "gone.txt"]);
    await runCheckpointGit(repoFixture.cwd, ["commit", "-m", "track gone"]);
    await unlink(join(repoFixture.cwd, "gone.txt"));

    const repoWorkspace = await createWorkspace({
      cwd: repoFixture.cwd,
      packageDir: repoFixture.packageDir,
    });
    const repoCheckpoint = await capture(repoWorkspace);
    expect(await repoCheckpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await writeFile(join(repoFixture.cwd, "gone.txt"), "restored\n", "utf8");
    expect(await repoCheckpoint.observe()).toBe("changed");
    expect(await repoCheckpoint.delta()).toEqual({
      added: 1,
      changed: 0,
      deleted: 0,
    });
  });

  it("returns unknown on scan failures and re-establishes observation before crediting changes across an unknown gap", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const blockedPath = join(fixture.cwd, "blocked.txt");
    await writeFile(blockedPath, "ok\n", "utf8");
    const originalMode = (await lstat(blockedPath)).mode & 0o777;

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, "README.md"), "edited-in-gap\n", "utf8");
    await chmod(blockedPath, 0o000);
    chmodTargets.push({ targetPath: blockedPath, mode: originalMode });

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await chmod(blockedPath, originalMode);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    expect(await checkpoint.observe()).toBe("unchanged");
    await writeFile(join(fixture.cwd, "README.md"), "edited-after\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
  });

  it("isolates subdirectory scope, linked worktrees, birdHome inside cwd, and survives launch cleanup", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);

    const subDirectory = join(fixture.cwd, "packages", "app");
    await mkdir(join(fixture.cwd, "packages", "sibling"), { recursive: true });
    await mkdir(subDirectory, { recursive: true });
    await writeFile(join(fixture.cwd, "root.txt"), "root\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling\n",
      "utf8",
    );
    await writeFile(join(subDirectory, "app.txt"), "v1\n", "utf8");
    await mkdir(join(subDirectory, "gone-dir"), { recursive: true });
    await writeFile(join(subDirectory, "gone-dir", "old.txt"), "old\n", "utf8");
    await runCheckpointGit(fixture.cwd, ["add", "."]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "nested scope"]);

    await rm(join(subDirectory, "gone-dir"), { recursive: true, force: true });
    await writeFile(join(subDirectory, "gone-dir"), "now a file\n", "utf8");

    const workspace = await createWorkspace({
      cwd: subDirectory,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, "root.txt"), "root-changed\n", "utf8");
    await writeFile(
      join(fixture.cwd, "packages", "sibling", "other.txt"),
      "sibling-changed\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    await rm(fixture.launchRoot, { recursive: true, force: true });
    const manifestAfterLaunchDelete = await readCheckpointManifest(
      checkpoint.directory,
    );
    expect(
      manifestAfterLaunchDelete.entries.find((entry) => {
        return entry.path === "gone-dir/old.txt";
      }),
    ).toEqual({ path: "gone-dir/old.txt", status: "absent" });

    const worktreeDir = join(fixture.root, "linked-wt");
    await runCheckpointGit(fixture.cwd, [
      "worktree",
      "add",
      "-b",
      "wt-branch",
      worktreeDir,
    ]);
    await mkdir(fixture.packageDir, { recursive: true });
    const wtWorkspace = await createWorkspace({
      cwd: worktreeDir,
      packageDir: fixture.packageDir,
    });
    const wtCheckpoint = await capture(wtWorkspace);
    await writeFile(join(worktreeDir, "README.md"), "wt-edit\n", "utf8");
    expect(await wtCheckpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });
    expect(await wtCheckpoint.observe()).toBe("changed");
    expect(await wtCheckpoint.observe()).toBe("unchanged");

    const embeddedFixture = await _makeFixture();
    const embeddedBirdHome = join(embeddedFixture.cwd, "local-magpie-home");
    const embeddedPackageDir = join(embeddedBirdHome, "launch", "package");
    await mkdir(embeddedPackageDir, { recursive: true });
    await writeFile(join(embeddedFixture.cwd, "keep.txt"), "keep\n", "utf8");
    const embeddedWorkspace = await createWorkspace({
      cwd: embeddedFixture.cwd,
      packageDir: embeddedPackageDir,
    });
    const embeddedEnum = await enumerate(embeddedWorkspace);
    expect(embeddedEnum.paths).toEqual(["keep.txt"]);
    expect(embeddedEnum.omissions["protected"]).toBeGreaterThanOrEqual(1);
  });

  it("handles tracked submodules, retained symlink parents, case renames, and exclusive manifest publish", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);

    const externalRepo = join(fixture.root, "ext-submod");
    await initCheckpointGitRepo(externalRepo);
    await runCheckpointGit(fixture.cwd, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      externalRepo,
      "submod",
    ]);
    await runCheckpointGit(fixture.cwd, ["commit", "-m", "add submodule"]);

    await mkdir(join(fixture.cwd, "dir"), { recursive: true });
    await writeFile(join(fixture.cwd, "dir", "tracked-note.tmp"), "note\n");
    await writeFile(join(fixture.cwd, "Foo.txt"), "case-content\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const listed = await enumerate(workspace);
    expect(listed.paths).not.toContain("submod");
    expect(listed.omissions["nested-repo"]).toBe(1);

    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    await expect(
      publishManifestAtomically({
        runDirectory: checkpoint.directory,
        manifest,
      }),
    ).rejects.toThrow();

    if (workspace.isCaseInsensitive) {
      await rename(join(fixture.cwd, "Foo.txt"), join(fixture.cwd, "foo.txt"));
      expect(await checkpoint.observe()).toBe("changed");
      expect(await checkpoint.delta()).toEqual({
        added: 1,
        changed: 0,
        deleted: 1,
      });
    }

    await writeFile(join(fixture.cwd, ".gitignore"), "dir/\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    const outsideDir = join(fixture.root, "outside-swap");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "tracked-note.tmp"), "outside\n");
    await rm(join(fixture.cwd, "dir"), { recursive: true, force: true });
    await symlink(outsideDir, join(fixture.cwd, "dir"));
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
  });

  it("rejects growth mid-read and unreadable directories", async () => {
    const growFixture = await _makeFixture();
    const growFile = join(growFixture.cwd, "grow.txt");
    await writeFile(growFile, "short\n", "utf8");
    const growWorkspace = await createWorkspace({
      cwd: growFixture.cwd,
      packageDir: growFixture.packageDir,
    });
    await expect(
      inspectRegularFileAndHash({
        workspace: growWorkspace,
        relativePath: "grow.txt",
        remainingBytes: MAX_CHECKPOINT_BYTES,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            await writeFile(growFile, "much-longer-concurrent-write\n", "utf8");
            return handle;
          },
        },
      }),
    ).rejects.toThrow(/changed|grew|size/i);

    const unreadableDirFixture = await _makeFixture();
    const lockedSubdir = join(unreadableDirFixture.cwd, "locked");
    await mkdir(lockedSubdir, { recursive: true });
    await writeFile(join(lockedSubdir, "a.txt"), "secret\n", "utf8");
    await chmod(lockedSubdir, 0o000);
    chmodTargets.push({ targetPath: lockedSubdir, mode: 0o700 });

    const lockedWorkspace = await createWorkspace({
      cwd: unreadableDirFixture.cwd,
      packageDir: unreadableDirFixture.packageDir,
    });
    await expect(capture(lockedWorkspace)).rejects.toThrow();
  });

  it("does not emit phantom changed progress after case-only rename followed by ignore rule", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    if (!workspace.isCaseInsensitive) {
      return;
    }

    await writeFile(join(fixture.cwd, "Foo.txt"), "case-content\n", "utf8");
    await mkdir(join(fixture.cwd, "SubDir"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "SubDir", "Bar.txt"),
      "nested-case\n",
      "utf8",
    );

    const checkpoint = await capture(workspace);
    await rename(join(fixture.cwd, "Foo.txt"), join(fixture.cwd, "foo.txt"));
    await rename(
      join(fixture.cwd, "SubDir", "Bar.txt"),
      join(fixture.cwd, "SubDir", "bar.txt"),
    );
    await rename(join(fixture.cwd, "SubDir"), join(fixture.cwd, "subdir"));

    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 2,
      changed: 0,
      deleted: 2,
    });

    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "*.txt\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 2,
      changed: 0,
      deleted: 2,
    });

    await writeFile(join(fixture.cwd, "foo.txt"), "edited-after\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.observe()).toBe("unchanged");
  });

  it("does not double-count retained bytes after case-only rename and ignore rule", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    if (!workspace.isCaseInsensitive) {
      return;
    }

    const sixtyMiB = 60 * 1024 * 1024;
    const bigPath = join(fixture.cwd, "Big.bin");
    await writeFile(bigPath, "");
    await truncate(bigPath, sixtyMiB);

    const checkpoint = await capture(workspace);
    await rename(bigPath, join(fixture.cwd, "big.bin"));
    expect(await checkpoint.observe()).toBe("changed");

    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "*.bin\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 1,
      changed: 0,
      deleted: 1,
    });
  }, 30_000);
});

describe("exact file-count and byte-size bounds on capture and rescan", () => {
  it("enforces exact 100 MiB (104_857_600 bytes) and +1 byte overflow on capture and rescan", async () => {
    expect(MAX_CHECKPOINT_BYTES).toBe(104_857_600);
    const fixture = await _makeFixture();
    const halfLimit = MAX_CHECKPOINT_BYTES / 2;
    const firstFile = join(fixture.cwd, "part-a.bin");
    const secondFile = join(fixture.cwd, "part-b.bin");
    await writeFile(firstFile, "");
    await writeFile(secondFile, "");
    await truncate(firstFile, halfLimit);
    await truncate(secondFile, halfLimit);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const overflowFile = join(fixture.cwd, "one-byte.bin");
    await writeFile(overflowFile, Buffer.from([0x41]));

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await expect(capture(workspace)).rejects.toThrow(/size|byte|limit|bound/i);

    await unlink(overflowFile);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  }, 30_000);

  it("enforces exact 10_000 files and 10_001 overflow on capture and rescan", async () => {
    expect(MAX_CHECKPOINT_FILES).toBe(10_000);
    const fixture = await _makeFixture();
    await populateManyEmptyFiles(fixture.cwd, MAX_CHECKPOINT_FILES);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const extraFile = join(fixture.cwd, "file-10001.txt");
    await writeFile(extraFile, "", "utf8");

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await expect(capture(workspace)).rejects.toThrow(/file|limit|bound/i);

    await unlink(extraFile);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  }, 60_000);
});

describe("nested bare repos, strict UTF-8 decoding, and incomparable retained files", () => {
  it("prunes nested bare repositories in plain and Git projects and fails closed on inspection errors", async () => {
    const plainFixture = await _makeFixture();
    await writeFile(join(plainFixture.cwd, "ordinary.txt"), "keep\n", "utf8");
    const nestedBare = join(plainFixture.cwd, "nested-bare");
    await mkdir(nestedBare, { recursive: true });
    await runCheckpointGit(nestedBare, ["init", "--bare"]);

    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    expect(plainWorkspace.git.status).toBe("none");

    const plainEnumerated = await enumerate(plainWorkspace);
    expect(plainEnumerated.paths).toEqual(["ordinary.txt"]);
    expect(plainEnumerated.omissions["nested-repo"]).toBe(1);

    const plainCheckpoint = await capture(plainWorkspace);
    const plainManifest = await readCheckpointManifest(
      plainCheckpoint.directory,
    );
    expect(
      plainManifest.entries.map((entry) => {
        return entry.path;
      }),
    ).toEqual(["ordinary.txt"]);

    const bareConfigPath = join(nestedBare, "config");
    await chmod(bareConfigPath, 0o000);
    chmodTargets.push({ targetPath: bareConfigPath, mode: 0o644 });
    await expect(enumerate(plainWorkspace)).rejects.toThrow(/git|inspect/i);
    await expect(capture(plainWorkspace)).rejects.toThrow(/git|inspect/i);

    const gitFixture = await _makeFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    const gitNestedBare = join(gitFixture.cwd, "vendor-bare");
    await mkdir(gitNestedBare, { recursive: true });
    await runCheckpointGit(gitNestedBare, ["init", "--bare"]);

    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    const gitEnumerated = await enumerate(gitWorkspace);
    expect(gitEnumerated.paths).toEqual(["README.md"]);
    expect(gitEnumerated.omissions["nested-repo"]).toBe(1);
  });

  it("fails closed in plain and Git checkpoint enumeration when a nested bare repo objects dir lacks search permission", async () => {
    const plainFixture = await _makeFixture();
    await writeFile(join(plainFixture.cwd, "keep.txt"), "ok\n", "utf8");
    await _initLockedEmptyObjectsBare(join(plainFixture.cwd, "bare-locked"));
    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    await expect(enumerate(plainWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
    await expect(capture(plainWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );

    const gitFixture = await _makeFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    await _initLockedEmptyObjectsBare(
      join(gitFixture.cwd, "vendor-bare-locked"),
    );
    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    await expect(enumerate(gitWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
    await expect(capture(gitWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
  });

  it("fails capture on invalid UTF-8 bytes in Git listings and plain directory entries", async () => {
    const gitFixture = await _makeFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    const blobHash = await runCheckpointGit(gitFixture.cwd, [
      "hash-object",
      "-w",
      "README.md",
    ]);
    const rawIndexRecord = Buffer.concat([
      Buffer.from(`100644 blob ${blobHash}\tbad`, "utf8"),
      Buffer.from([0xff]),
      Buffer.from(".txt\0", "utf8"),
    ]);
    await runCheckpointGitWithBytes(
      gitFixture.cwd,
      ["update-index", "-z", "--index-info"],
      rawIndexRecord,
    );

    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    await expect(enumerate(gitWorkspace)).rejects.toThrow(/utf-8|encoding/i);
    await expect(capture(gitWorkspace)).rejects.toThrow(/utf-8|encoding/i);
    let gitGuardRuns: string[] = [];
    try {
      gitGuardRuns = await readdir(join(gitFixture.birdHome, "guards"));
    } catch {
      gitGuardRuns = [];
    }
    expect(gitGuardRuns).toEqual([]);

    const plainFixture = await _makeFixture();
    await writeFile(join(plainFixture.cwd, "good.txt"), "ok\n", "utf8");
    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    let observedBufferEncoding = false;
    await expect(
      enumerateDetailed(plainWorkspace, {
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (options?.encoding === "buffer") {
              observedBufferEncoding = true;
            }
            const realHandle = await _openTestPlainDir(directoryPath, options);
            let emittedInvalid = false;
            return {
              path: realHandle.path,
              read: async () => {
                if (!emittedInvalid) {
                  emittedInvalid = true;
                  return {
                    name: Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74]),
                  };
                }
                return realHandle.read();
              },
              close: () => {
                return realHandle.close();
              },
            };
          },
        },
      }),
    ).rejects.toThrow(/utf-8|encoding/i);
    expect(observedBufferEncoding).toBe(true);

    expect(() => {
      return extractStrictNulEntries(
        Buffer.from([0x62, 0x61, 0x64, 0xff, 0x00]),
      );
    }).toThrow(/utf-8|encoding/i);
    expect(() => {
      return extractStrictNulEntries(
        Buffer.from([0x62, 0x61, 0x64, 0xfe, 0x00]),
      );
    }).toThrow(/utf-8|encoding/i);
    expect(() => {
      return decodeStrictUtf8Bytes(Buffer.from([0xe2, 0x82]));
    }).toThrow(/utf-8|encoding/i);
    expect(
      extractStrictNulEntries(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x00]))
        .extracted,
    ).toEqual(["\uFEFFa"]);
  });

  it("returns unknown from observe and delta instead of fake deletion when a retained file becomes hard-linked or excluded", async () => {
    const fixture = await _makeFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const trackedPath = join(fixture.cwd, "tracked.txt");
    await writeFile(trackedPath, "stable-bytes\n", "utf8");
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", "nested.txt"), "nested\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const externalAlias = join(fixture.root, "external-hardlink.txt");
    await link(trackedPath, externalAlias);

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await unlink(externalAlias);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
    expect(await checkpoint.observe()).toBe("unchanged");

    await initCheckpointGitRepo(join(fixture.cwd, "sub"));
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    const symlinkFixture = await _makeFixture();
    const origPath = join(symlinkFixture.cwd, "file.txt");
    await writeFile(origPath, "original\n", "utf8");
    const symlinkWs = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    const symlinkCheckpoint = await capture(symlinkWs);
    await unlink(origPath);
    await symlink("other.txt", origPath);
    expect(await symlinkCheckpoint.observe()).toBe("unknown");
    expect(await symlinkCheckpoint.delta()).toBe("unknown");
  });
});
