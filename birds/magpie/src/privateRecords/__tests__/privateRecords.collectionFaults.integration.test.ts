import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  pathExists,
  wrapFileHandle,
} from "../../planning/store/__tests__/storeFixtureHelpers.ts";
import {
  BLOCKING_MARKER_FILENAME,
  LOCK_FILENAME,
} from "../privateRecords.constants.ts";
import type { RecordIo } from "../privateRecords.types.ts";
import {
  assertCleanRecordEntries,
  createRecordDirectory,
} from "../recordDirectoryHelpers.ts";
import { createEffectiveRecordIo } from "../recordPrimitivesHelpers.ts";
import { readRecordFile } from "../recordReadHelpers.ts";
import {
  BUILD_REMEDY,
  createBuildFixture,
  replaceBuildFile,
} from "./privateRecordsTestHelpers.ts";

const io = createEffectiveRecordIo();

afterEach(cleanupCheckpointTestFixtures);

describe("builds collection faults", () => {
  it("refuses a symlinked builds directory without writing through it", async () => {
    const { root, buildsDirectory, ref } = await createBuildFixture();
    const outsideDirectory = join(root, "outside");
    await mkdir(outsideDirectory, { mode: 0o700 });
    await symlink(outsideDirectory, buildsDirectory);

    await expect(createRecordDirectory({ ref, io })).rejects.toThrow(
      "Unsafe builds directory: must be a real directory.",
    );
    expect(await readdir(outsideDirectory)).toEqual([]);
  });

  it("refuses an existing build once builds becomes a symlink", async () => {
    const { root, buildsDirectory, ref } = await createBuildFixture();
    await createRecordDirectory({ ref, io });
    await replaceBuildFile({ ref, json: '{"n":1}' });
    const movedDirectory = join(root, "moved-builds");
    await rename(buildsDirectory, movedDirectory);
    await symlink(movedDirectory, buildsDirectory);

    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io }),
    ).rejects.toThrow("Unsafe builds directory: must be a real directory.");
    await expect(replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
      "Unsafe builds directory: must be a real directory.",
    );
    expect(
      await readFile(join(movedDirectory, ref.id, "build.json"), "utf8"),
    ).toBe('{"n":1}');
  });

  it("refuses builds and build directories that are not 0700", async () => {
    const { buildsDirectory, buildDirectory, ref } = await createBuildFixture();
    await createRecordDirectory({ ref, io });
    await replaceBuildFile({ ref, json: '{"n":1}' });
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
    await expect(replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
      "Unsafe build record directory: directory permissions must be 0700.",
    );
  });

  it("refuses a leftover lock without stealing it", async () => {
    const { buildDirectory, ref } = await createBuildFixture();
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
      replaceBuildFile({ ref, json: '{"n":1}' }),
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
    const { buildDirectory, ref } = await createBuildFixture();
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
      replaceBuildFile({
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
    await expect(replaceBuildFile({ ref, json: '{"n":2}' })).rejects.toThrow(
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
    const { buildsDirectory, ref } = await createBuildFixture(id);
    const invalidMessage =
      "Invalid delivery record identifier: expected 32 hex chars.";

    await expect(createRecordDirectory({ ref, io })).rejects.toThrow(
      invalidMessage,
    );
    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io }),
    ).rejects.toThrow(invalidMessage);
    await expect(replaceBuildFile({ ref, json: "{}" })).rejects.toThrow(
      invalidMessage,
    );
    expect(await pathExists(buildsDirectory)).toBe(false);
  });
});
