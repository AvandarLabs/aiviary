import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { generateStorageHexId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  hashFileBytes,
  pathExists,
  wrapFileHandle,
} from "../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPlanHarness } from "../../planning/store/__tests__/storeTestHelpers.ts";
import { NEW_RUN_REMEDY } from "../../planning/store/store.constants.ts";
import { createNewRunDirectory } from "../../planning/store/storeDirectoryHelpers.ts";
import { withPlanRunLock } from "../../planning/store/storeLockHelpers.ts";
import {
  BLOCKING_MARKER_FILENAME,
  LOCK_FILENAME,
} from "../privateRecords.constants.ts";
import type { RecordIo, RecordRef } from "../privateRecords.types.ts";
import {
  assertCleanRecordEntries,
  createRecordDirectory,
} from "../recordDirectoryHelpers.ts";
import { withRecordLock } from "../recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../recordPrimitivesHelpers.ts";
import {
  publishExclusiveRecordFile,
  replaceRecordFile,
} from "../recordPublishHelpers.ts";
import { readRecordFile } from "../recordReadHelpers.ts";

const BUILD_REMEDY = "Start a new build with --magpie-build <plan-id>.";
const io = createEffectiveRecordIo();

afterEach(cleanupCheckpointTestFixtures);

/** Points a fresh `builds` reference at a disposable validated scope. */
async function _createBuildFixture(id = generateStorageHexId()): Promise<{
  root: string;
  buildsDirectory: string;
  buildDirectory: string;
  ref: RecordRef;
}> {
  const harness = await createPlanHarness();
  const buildsDirectory = join(harness.home, "builds");
  return {
    root: harness.root,
    buildsDirectory,
    buildDirectory: join(buildsDirectory, id),
    ref: {
      scope: harness.scope,
      collection: "builds",
      id,
      remedy: BUILD_REMEDY,
    },
  };
}

/** Replaces `build.json` under the lock and returns its published pin. */
function _replaceBuildFile(
  options: Readonly<{ ref: RecordRef; json: string; recordIo?: RecordIo }>,
): ReturnType<typeof replaceRecordFile> {
  const { ref, json } = options;
  const effectiveIo = createEffectiveRecordIo(options.recordIo);
  return withRecordLock({
    ref,
    io: effectiveIo,
    run: (lock) => {
      return replaceRecordFile({
        ref,
        lock,
        fileName: "build.json",
        payload: Buffer.from(json),
        io: effectiveIo,
      });
    },
  });
}

/** Publishes `handoff.json` exclusively under the lock. */
function _publishHandoffFile(
  options: Readonly<{ ref: RecordRef; json: string }>,
): ReturnType<typeof publishExclusiveRecordFile> {
  const { ref, json } = options;
  return withRecordLock({
    ref,
    io,
    run: (lock) => {
      return publishExclusiveRecordFile({
        ref,
        lock,
        fileName: "handoff.json",
        payload: Buffer.from(json),
        io,
      });
    },
  });
}

/** Reads the permission bits and link count of one private path. */
async function _readModeAndLinks(
  path: string,
): Promise<{ mode: number; links: number }> {
  const stats = await lstat(path);
  return { mode: stats.mode & 0o7777, links: stats.nlink };
}

describe("private records in the builds collection", () => {
  it("publishes, replaces and rereads files in one private build directory", async () => {
    const { buildDirectory, buildsDirectory, ref } =
      await _createBuildFixture();
    const directories = await createRecordDirectory({ ref, io });
    expect(directories.recordDirectory).toBe(buildDirectory);

    const handoff = await _publishHandoffFile({ ref, json: '{"title":"x"}' });
    await _replaceBuildFile({ ref, json: '{"n":1}' });
    const build = await _replaceBuildFile({ ref, json: '{"n":2}' });

    expect(
      (
        await readRecordFile({
          ref,
          fileName: "build.json",
          maxBytes: 1024,
          io,
        })
      ).bytes.toString(),
    ).toBe('{"n":2}');
    const reopenedBuild = await readRecordFile({
      ref,
      fileName: "build.json",
      maxBytes: 1024,
      io,
    });
    const reopenedHandoff = await readRecordFile({
      ref,
      fileName: "handoff.json",
      maxBytes: 1024,
      io,
    });
    expect(reopenedHandoff.bytes.toString()).toBe('{"title":"x"}');
    expect(reopenedBuild).toMatchObject(build);
    expect(reopenedHandoff).toMatchObject(handoff);
    expect(build.sha256).toBe(
      await hashFileBytes(join(buildDirectory, "build.json")),
    );

    expect((await _readModeAndLinks(buildsDirectory)).mode).toBe(0o700);
    expect((await _readModeAndLinks(buildDirectory)).mode).toBe(0o700);
    expect((await readdir(buildDirectory)).sort()).toEqual([
      "build.json",
      "handoff.json",
    ]);
    expect(await _readModeAndLinks(join(buildDirectory, "build.json"))).toEqual(
      { mode: 0o600, links: 1 },
    );
    expect(
      await _readModeAndLinks(join(buildDirectory, "handoff.json")),
    ).toEqual({ mode: 0o600, links: 1 });

    await expect(
      _publishHandoffFile({ ref, json: '{"title":"y"}' }),
    ).rejects.toThrow(
      `Delivery record ${ref.id} blocked during handoff-publish. ${BUILD_REMEDY}`,
    );
    expect(await readFile(join(buildDirectory, "handoff.json"), "utf8")).toBe(
      '{"title":"x"}',
    );
  });

  it("refuses to read a file over the read cap", async () => {
    const { ref } = await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    await _replaceBuildFile({ ref, json: '{"n":1}' });

    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 6, io }),
    ).rejects.toThrow(/delivery build: file exceeds maximum byte cap/);
  });

  it.each([
    ["a path outside the record", "../build.json"],
    ["an unlisted name", "notes.json"],
    ["the undone directory", "undone"],
  ])("refuses %s as a file name and stays usable", async (_label, fileName) => {
    const { buildDirectory, ref } = await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    await _replaceBuildFile({ ref, json: '{"n":1}' });
    await mkdir(join(buildDirectory, "undone"), { mode: 0o700 });
    const unknownName = `Unknown builds file name: ${fileName}.`;
    const payload = Buffer.from("{}");

    await expect(
      readRecordFile({ ref, fileName, maxBytes: 1024, io }),
    ).rejects.toThrow(unknownName);
    await expect(
      withRecordLock({
        ref,
        io,
        run: (lock) => {
          return replaceRecordFile({ ref, lock, fileName, payload, io });
        },
      }),
    ).rejects.toThrow(unknownName);
    await expect(
      withRecordLock({
        ref,
        io,
        run: (lock) => {
          return publishExclusiveRecordFile({
            ref,
            lock,
            fileName,
            payload,
            io,
          });
        },
      }),
    ).rejects.toThrow(unknownName);

    // Nothing was written, and an `undone` directory does not close a record.
    expect((await readdir(buildDirectory)).sort()).toEqual([
      "build.json",
      "undone",
    ]);
    await _replaceBuildFile({ ref, json: '{"n":2}' });
    expect(await readFile(join(buildDirectory, "build.json"), "utf8")).toBe(
      '{"n":2}',
    );
  });
});

describe("builds collection faults", () => {
  it("refuses a symlinked builds directory without writing through it", async () => {
    const { root, buildsDirectory, ref } = await _createBuildFixture();
    const outsideDirectory = join(root, "outside");
    await mkdir(outsideDirectory, { mode: 0o700 });
    await symlink(outsideDirectory, buildsDirectory);

    await expect(createRecordDirectory({ ref, io })).rejects.toThrow(
      "Unsafe builds directory: must be a real directory.",
    );
    expect(await readdir(outsideDirectory)).toEqual([]);
  });

  it("refuses an existing build once builds becomes a symlink", async () => {
    const { root, buildsDirectory, ref } = await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    await _replaceBuildFile({ ref, json: '{"n":1}' });
    const movedDirectory = join(root, "moved-builds");
    await rename(buildsDirectory, movedDirectory);
    await symlink(movedDirectory, buildsDirectory);

    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io }),
    ).rejects.toThrow("Unsafe builds directory: must be a real directory.");
    await expect(_replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
      "Unsafe builds directory: must be a real directory.",
    );
    expect(
      await readFile(join(movedDirectory, ref.id, "build.json"), "utf8"),
    ).toBe('{"n":1}');
  });

  it("refuses builds and build directories that are not 0700", async () => {
    const { buildsDirectory, buildDirectory, ref } =
      await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    await _replaceBuildFile({ ref, json: '{"n":1}' });
    const readBuild = () => {
      return readRecordFile({
        ref,
        fileName: "build.json",
        maxBytes: 1024,
        io,
      });
    };

    await chmod(buildsDirectory, 0o755);
    trackChmodRestore({ targetPath: buildsDirectory, mode: 0o700 });
    await expect(readBuild()).rejects.toThrow(
      "Unsafe builds directory: directory permissions must be 0700.",
    );
    await chmod(buildsDirectory, 0o700);

    await chmod(buildDirectory, 0o755);
    trackChmodRestore({ targetPath: buildDirectory, mode: 0o700 });
    await expect(readBuild()).rejects.toThrow(
      "Unsafe build record directory: directory permissions must be 0700.",
    );
    await expect(_replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
      "Unsafe build record directory: directory permissions must be 0700.",
    );
  });

  it("refuses a leftover lock without stealing it", async () => {
    const { buildDirectory, ref } = await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    const lockPath = join(buildDirectory, LOCK_FILENAME);
    await writeFile(lockPath, "", { mode: 0o600 });
    const lockBefore = await lstat(lockPath, { bigint: true });

    const lockedError = {
      name: "RecordLockedError",
      message: `Delivery record ${ref.id} is locked by another writer or a leftover lock.`,
      fix: expect.stringContaining(BUILD_REMEDY),
    };
    await expect(
      _replaceBuildFile({ ref, json: '{"n":1}' }),
    ).rejects.toMatchObject(lockedError);
    await expect(
      assertCleanRecordEntries({
        ref,
        recordDirectory: buildDirectory,
        allowLock: false,
        io,
      }),
    ).rejects.toMatchObject(lockedError);

    expect((await lstat(lockPath, { bigint: true })).ino).toBe(lockBefore.ino);
    expect(await readdir(buildDirectory)).toEqual([LOCK_FILENAME]);
  });

  it("blocks the build after a failed directory sync", async () => {
    const { buildDirectory, ref } = await _createBuildFixture();
    await createRecordDirectory({ ref, io });
    const failedDirectorySyncIo: RecordIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (String(filePath) !== buildDirectory) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated directory fsync EIO");
          },
        });
      },
    };

    await expect(
      _replaceBuildFile({
        ref,
        json: '{"n":1}',
        recordIo: failedDirectorySyncIo,
      }),
    ).rejects.toThrow(
      `Delivery record ${ref.id} blocked during build-publish. ${BUILD_REMEDY}`,
    );
    expect(
      await pathExists(join(buildDirectory, BLOCKING_MARKER_FILENAME)),
    ).toBe(true);

    const blockedMessage = `Delivery record ${ref.id} is blocked after an interrupted publication or uncertain sync. ${BUILD_REMEDY}`;
    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io }),
    ).rejects.toThrow(blockedMessage);
    await expect(_replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
      blockedMessage,
    );
  });

  it.each([
    ["traversal", "../escape"],
    ["a prefix", `run-${"a".repeat(32)}`],
    ["uppercase", "A".repeat(32)],
    ["31 digits", "a".repeat(31)],
    ["33 digits", "a".repeat(33)],
    ["a newline", `${"a".repeat(32)}\n`],
    ["nothing", ""],
  ])("refuses a build ID with %s before touching disk", async (_label, id) => {
    const { buildsDirectory, ref } = await _createBuildFixture(id);
    const invalidMessage =
      "Invalid delivery record identifier: expected 32 hex chars.";

    await expect(createRecordDirectory({ ref, io })).rejects.toThrow(
      invalidMessage,
    );
    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io }),
    ).rejects.toThrow(invalidMessage);
    await expect(_replaceBuildFile({ ref, json: "{}" })).rejects.toThrow(
      invalidMessage,
    );
    expect(await pathExists(buildsDirectory)).toBe(false);
  });
});

describe("plans collection wording", () => {
  it("keeps the planning store's exact errors through the shared code", async () => {
    const { scope } = await createPlanHarness();
    const runId = generateStorageHexId();
    const runUnderLock = (stage?: string) => {
      return withPlanRunLock({
        scope,
        runId,
        io,
        operation: async (lock) => {
          if (stage !== undefined) {
            lock.markAmbiguous(stage);
          }
          throw new Error("Simulated interruption");
        },
      });
    };
    const { runDirectory } = await createNewRunDirectory({ scope, runId, io });

    await expect(createNewRunDirectory({ scope, runId, io })).rejects.toThrow(
      `Planning run directory already exists for ${runId}. ${NEW_RUN_REMEDY}`,
    );

    const lockPath = join(runDirectory, LOCK_FILENAME);
    await writeFile(lockPath, "", { mode: 0o600 });
    await expect(runUnderLock()).rejects.toMatchObject({
      name: "PlanRunLockedError",
      message: `Planning run ${runId} is locked by another writer or a leftover lock.`,
      fix: "Wait for the other planning command to finish, then retry the same command. Start a new planning run with --magpie-plan only if no writer is alive.",
      cause: { code: "EEXIST" },
    });
    await unlink(lockPath);

    await expect(runUnderLock("draft-publish")).rejects.toThrow(
      `Planning run ${runId} blocked during draft-publish. ${NEW_RUN_REMEDY}`,
    );
    await expect(runUnderLock()).rejects.toThrow(
      `Planning run ${runId} is blocked after an interrupted publication or uncertain sync. ${NEW_RUN_REMEDY}`,
    );
  });
});
