import {
  lstat,
  mkdir,
  readFile,
  readdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { generateStorageHexId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { hashFileBytes } from "../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPlanHarness } from "../../planning/store/__tests__/storeTestHelpers.ts";
import { NEW_RUN_REMEDY } from "../../planning/store/store.constants.ts";
import { createNewRunDirectory } from "../../planning/store/storeDirectoryHelpers.ts";
import { withPlanRunLock } from "../../planning/store/storeLockHelpers.ts";
import { LOCK_FILENAME } from "../privateRecords.constants.ts";
import type { RecordRef } from "../privateRecords.types.ts";
import { createRecordDirectory } from "../recordDirectoryHelpers.ts";
import { withRecordLock } from "../recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../recordPrimitivesHelpers.ts";
import {
  publishExclusiveRecordFile,
  replaceRecordFile,
} from "../recordPublishHelpers.ts";
import { readRecordFile } from "../recordReadHelpers.ts";
import {
  BUILD_REMEDY,
  createBuildFixture,
  replaceBuildFile,
} from "./privateRecordsTestHelpers.ts";
const io = createEffectiveRecordIo();

afterEach(cleanupCheckpointTestFixtures);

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
    const { buildDirectory, buildsDirectory, ref } = await createBuildFixture();
    const directories = await createRecordDirectory({ ref, io });
    expect(directories.recordDirectory).toBe(buildDirectory);

    const handoff = await _publishHandoffFile({ ref, json: '{"title":"x"}' });
    await replaceBuildFile({ ref, json: '{"n":1}' });
    const build = await replaceBuildFile({ ref, json: '{"n":2}' });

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
    const { ref } = await createBuildFixture();
    await createRecordDirectory({ ref, io });
    await replaceBuildFile({ ref, json: '{"n":1}' });

    await expect(
      readRecordFile({ ref, fileName: "build.json", maxBytes: 6, io }),
    ).rejects.toThrow(/delivery build: file exceeds maximum byte cap/);
  });

  it.each([
    ["a path outside the record", "../build.json"],
    ["an unlisted name", "notes.json"],
    ["the undone directory", "undone"],
  ])("refuses %s as a file name and stays usable", async (_label, fileName) => {
    const { buildDirectory, ref } = await createBuildFixture();
    await createRecordDirectory({ ref, io });
    await replaceBuildFile({ ref, json: '{"n":1}' });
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
    await replaceBuildFile({ ref, json: '{"n":2}' });
    expect(await readFile(join(buildDirectory, "build.json"), "utf8")).toBe(
      '{"n":2}',
    );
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
