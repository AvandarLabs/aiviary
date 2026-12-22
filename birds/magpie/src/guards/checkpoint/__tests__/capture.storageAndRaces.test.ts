import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import { MAX_CHECKPOINT_BYTES } from "../checkpoint.types.ts";
import { inspectRegularFileAndHash } from "../fileCaptureHelpers.ts";
import { readCheckpointManifest } from "../storageHelpers/manifestStorageHelpers.ts";
import {
  createPrivateRunStorage,
  openExclusivePrivateBlob,
} from "../storageHelpers/storageHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  createNamedFifo,
  initCheckpointGitRepo,
  makeSha256HexFromContent,
  runCheckpointGit,
  trackChmodRestore,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("capture storage privacy and file races", () => {
  it("captures dirty, staged, untracked, binary, modes, and tracked absence privately without mutating Git state", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);

    await writeFile(join(fixture.cwd, "deleted.txt"), "tracked\n", "utf8");
    await writeFile(join(fixture.cwd, "dirty.txt"), "committed\n", "utf8");
    await writeFile(join(fixture.cwd, "script.sh"), "#!/bin/sh\necho hi\n");
    await chmod(join(fixture.cwd, "script.sh"), 0o755);
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "."],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "baseline"],
    });

    await writeFile(join(fixture.cwd, "dirty.txt"), "staged\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "dirty.txt"],
    });
    await writeFile(join(fixture.cwd, "dirty.txt"), "dirty-bytes\n", "utf8");
    await unlink(join(fixture.cwd, "deleted.txt"));

    const binaryBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x80, 0x0a]);
    await writeFile(join(fixture.cwd, "raw.bin"), binaryBytes);
    await writeFile(join(fixture.cwd, "untracked.txt"), "untracked\n", "utf8");

    const indexPath = join(fixture.cwd, ".git", "index");
    const headPath = join(fixture.cwd, ".git", "HEAD");
    const indexBefore = await readFile(indexPath);
    const headBefore = await readFile(headPath);
    const refsBefore = await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["show-ref"],
    });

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
      expect(dirtyEntry.sha256).toBe(makeSha256HexFromContent("dirty-bytes\n"));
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
      expect(binaryEntry.sha256).toBe(makeSha256HexFromContent(binaryBytes));
    }

    expect(byPath.get("deleted.txt")).toEqual({
      path: "deleted.txt",
      status: "absent",
    });

    expect(await readFile(indexPath)).toEqual(indexBefore);
    expect(await readFile(headPath)).toEqual(headBefore);
    expect(
      await runCheckpointGit({
        repositoryDirectory: fixture.cwd,
        args: ["show-ref"],
      }),
    ).toBe(refsBefore);
  });

  it("rejects unsafe guard storage, retries run-ID collisions, and rejects exhausted blob-ID collisions", async () => {
    const symlinkFixture = await createCheckpointTempFixture();
    await writeFile(join(symlinkFixture.cwd, "a.txt"), "a\n", "utf8");
    const externalGuards = join(symlinkFixture.root, "external-guards");
    await mkdir(externalGuards, { mode: 0o700 });
    await symlink(externalGuards, join(symlinkFixture.birdHome, "guards"));
    const symlinkWorkspace = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    await expect(capture(symlinkWorkspace)).rejects.toThrow(/symlink|unsafe/i);

    const loosePermFixture = await createCheckpointTempFixture();
    await writeFile(join(loosePermFixture.cwd, "a.txt"), "a\n", "utf8");
    await mkdir(join(loosePermFixture.birdHome, "guards"), { mode: 0o755 });
    await chmod(join(loosePermFixture.birdHome, "guards"), 0o755);
    const looseWorkspace = await createWorkspace({
      cwd: loosePermFixture.cwd,
      packageDir: loosePermFixture.packageDir,
    });
    await expect(capture(looseWorkspace)).rejects.toThrow(/permission|unsafe/i);

    const collisionFixture = await createCheckpointTempFixture();
    const collisionWorkspace = await createWorkspace({
      cwd: collisionFixture.cwd,
      packageDir: collisionFixture.packageDir,
    });
    const first = await createPrivateRunStorage({
      workspace: collisionWorkspace,
      generateId: () => {
        return "aaaaaaaaaaaaaaaa0000000000000001";
      },
    });
    let attempts = 0;
    const second = await createPrivateRunStorage({
      workspace: collisionWorkspace,
      generateId: () => {
        attempts += 1;
        return attempts === 1
          ? "aaaaaaaaaaaaaaaa0000000000000001"
          : "aaaaaaaaaaaaaaaa0000000000000002";
      },
    });
    expect(second.runDirectory).not.toBe(first.runDirectory);

    const firstBlob = await openExclusivePrivateBlob({
      filesDirectory: first.filesDirectory,
      generateId: () => {
        return "bbbbbbbbbbbbbbbb0000000000000001";
      },
    });
    await firstBlob.fileHandle.close();
    await expect(
      openExclusivePrivateBlob({
        filesDirectory: first.filesDirectory,
        generateId: () => {
          return "bbbbbbbbbbbbbbbb0000000000000001";
        },
        maxAttempts: 2,
      }),
    ).rejects.toThrow(/collision|create/i);
  });

  it("rejects partial capture on unreadable files, growth, or mid-read races without leaving a manifest", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "good.txt"), "ok\n", "utf8");
    const unreadablePath = join(fixture.cwd, "secret.txt");
    await writeFile(unreadablePath, "nope\n", "utf8");
    await chmod(unreadablePath, 0o000);
    trackChmodRestore({ targetPath: unreadablePath, mode: 0o600 });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    await expect(capture(workspace)).rejects.toThrow();

    const guardsDirectory = join(fixture.birdHome, "guards");
    const remainingRuns = await readdir(guardsDirectory).catch(() => {
      return [];
    });
    expect(remainingRuns).toEqual([]);

    const raceFixture = await createCheckpointTempFixture();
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

    const truncateFixture = await createCheckpointTempFixture();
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

    const symlinkRaceFixture = await createCheckpointTempFixture();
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

    const growFixture = await createCheckpointTempFixture();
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

    const unreadableDirFixture = await createCheckpointTempFixture();
    const lockedSubdir = join(unreadableDirFixture.cwd, "locked");
    await mkdir(lockedSubdir, { recursive: true });
    await writeFile(join(lockedSubdir, "a.txt"), "secret\n", "utf8");
    await chmod(lockedSubdir, 0o000);
    trackChmodRestore({ targetPath: lockedSubdir, mode: 0o700 });
    const lockedWorkspace = await createWorkspace({
      cwd: unreadableDirFixture.cwd,
      packageDir: unreadableDirFixture.packageDir,
    });
    await expect(capture(lockedWorkspace)).rejects.toThrow();
  });

  it("rejects a FIFO-swap race immediately via O_NONBLOCK without hanging", async () => {
    const fixture = await createCheckpointTempFixture();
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
});
