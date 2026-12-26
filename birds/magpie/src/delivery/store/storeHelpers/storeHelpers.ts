import { isDeepStrictEqual } from "node:util";
import { generateStorageHexId } from "../../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { getErrnoCodeFromError } from "../../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createDecimalIdentityFromFileIdentity } from "../../../planning/sharedHelpers/fileIdentityHelpers.ts";
import { decodeStrictJsonObject } from "../../../planning/sharedHelpers/jsonObjectHelpers.ts";
import type { PinnedFileRef } from "../../../planning/store/store.types.ts";
import {
  arePinnedFileRefsEqual,
  createPinnedFileRefFromPublication,
} from "../../../planning/store/storePrimitivesHelpers.ts";
import type {
  EffectiveRecordIo,
  HeldRecordLock,
  RecordIo,
  RecordRef,
} from "../../../privateRecords/privateRecords.types.ts";
import {
  assertCleanRecordEntries,
  assertRecordDirectoryChain,
  cleanupEmptyRecordDirectory,
  createRecordDirectory,
} from "../../../privateRecords/recordDirectoryHelpers.ts";
import { withRecordLock } from "../../../privateRecords/recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../../../privateRecords/recordPrimitivesHelpers.ts";
import { replaceRecordFile } from "../../../privateRecords/recordPublishHelpers.ts";
import { readRecordFile } from "../../../privateRecords/recordReadHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import { BUILD_RECORD_SCHEMA } from "../../records/deliverySchemas.ts";

/** Largest `build.json` that is written or read (16 MiB). */
export const MAX_BUILD_BYTES = 16 * 1024 * 1024;

/** Recovery advice for a build that cannot continue. */
export const NEW_BUILD_REMEDY =
  "Start a new build with --magpie-build <plan-id>.";

const _BUILD_FILE_NAME = "build.json";

/** A validated build record and the exact file it was read from. */
export type SavedBuild = { record: BuildRecord; pin: PinnedFileRef };

type BuildFileContext = { ref: RecordRef; io: EffectiveRecordIo };

type EncodedBuild = { payload: Buffer; record: BuildRecord };

/** Points at one build inside the private `builds` collection. */
export function createBuildRef(
  options: Readonly<{ scope: WorkspaceScope; buildId: string }>,
): RecordRef {
  return {
    scope: options.scope,
    collection: "builds",
    id: options.buildId,
    remedy: NEW_BUILD_REMEDY,
  };
}

/** Allocates a random 32-hex build ID. */
export function allocateBuildId(): string {
  return generateStorageHexId();
}

/** Refuses a record of another build, folder, or replaced folder. */
function _assertBuildMatchesRef(
  options: Readonly<{ ref: RecordRef; record: Readonly<BuildRecord> }>,
): void {
  const { ref, record } = options;
  const { cwd, cwdIdentity } = record.workspace;
  if (record.buildId !== ref.id) {
    throw new Error(
      `The record of build ${ref.id} belongs to build ${record.buildId}. ${ref.remedy}`,
    );
  }
  if (cwd !== ref.scope.cwd) {
    throw new Error(
      `Build ${ref.id} belongs to ${cwd}. Run the command in that folder.`,
    );
  }
  const liveIdentity = createDecimalIdentityFromFileIdentity(
    ref.scope.cwdIdentity,
  );
  if (!isDeepStrictEqual(cwdIdentity, liveIdentity)) {
    throw new Error(
      `The folder ${cwd} was replaced since build ${ref.id} started. ${ref.remedy}`,
    );
  }
}

/** Decodes `build.json` and checks that it describes the build in `ref`. */
function _decodeBuild(
  options: Readonly<{ ref: RecordRef; bytes: Buffer }>,
): BuildRecord {
  const { ref, bytes } = options;
  const parsed = BUILD_RECORD_SCHEMA.safeParse(
    decodeStrictJsonObject({
      rawBytes: bytes,
      label: `record of build ${ref.id}`,
      maxBytes: MAX_BUILD_BYTES,
    }),
  );
  if (!parsed.success) {
    throw new Error(
      `The record of build ${ref.id} is not valid. ${ref.remedy}`,
      { cause: parsed.error },
    );
  }
  _assertBuildMatchesRef({ ref, record: parsed.data });
  return parsed.data;
}

/**
 * Encodes a record as the content of `build.json`.
 *
 * Validates it by decoding those bytes with the rules of a read, so that
 * nothing is saved that could not be read again.
 */
function _encodeBuild(
  options: Readonly<{ ref: RecordRef; record: Readonly<BuildRecord> }>,
): EncodedBuild {
  const { ref } = options;
  const payload = Buffer.from(`${JSON.stringify(options.record)}\n`, "utf8");
  return { payload, record: _decodeBuild({ ref, bytes: payload }) };
}

/** Reads `build.json`, inside or outside the record lock. */
async function _readBuildFile(
  options: Readonly<BuildFileContext>,
): Promise<SavedBuild> {
  const { ref, io } = options;
  const fileRead = await readRecordFile({
    ref,
    fileName: _BUILD_FILE_NAME,
    maxBytes: MAX_BUILD_BYTES,
    io,
  });
  return {
    record: _decodeBuild({ ref, bytes: fileRead.bytes }),
    pin: createPinnedFileRefFromPublication(fileRead),
  };
}

/** Replaces `build.json` and returns what a later read would return. */
async function _replaceBuildFile(
  options: Readonly<
    BuildFileContext & { lock: HeldRecordLock; encoded: EncodedBuild }
  >,
): Promise<SavedBuild> {
  const { ref, lock, encoded, io } = options;
  const published = await replaceRecordFile({
    ref,
    lock,
    fileName: _BUILD_FILE_NAME,
    payload: encoded.payload,
    io,
  });
  return {
    record: encoded.record,
    pin: createPinnedFileRefFromPublication(published),
  };
}

/** Lists the fields that stay as they were when the build started. */
function _pickPinnedFields(
  record: Readonly<BuildRecord>,
): Partial<BuildRecord> {
  const { planId, createdAt, planPins, checks, startGit } = record;
  const { startIgnoredPaths } = record;
  return { planId, createdAt, planPins, checks, startGit, startIgnoredPaths };
}

/**
 * Saves the first record of a new build.
 *
 * Refuses an ID that already exists, and leaves no empty directory behind when
 * nothing could be written.
 */
export async function createBuild(
  options: Readonly<{
    scope: WorkspaceScope;
    build: BuildRecord;
    io?: Readonly<RecordIo>;
  }>,
): Promise<SavedBuild> {
  const { scope, build } = options;
  const io = createEffectiveRecordIo(options.io);
  const ref = createBuildRef({ scope, buildId: build.buildId });
  const encoded = _encodeBuild({ ref, record: build });
  const directories = await createRecordDirectory({ ref, io });
  try {
    return await withRecordLock({
      ref,
      expectedCollectionIdentity: directories.collectionDirectoryIdentity,
      expectedRecordIdentity: directories.recordDirectoryIdentity,
      io,
      run: (lock) => {
        return _replaceBuildFile({ ref, lock, encoded, io });
      },
    });
  } catch (error: unknown) {
    await cleanupEmptyRecordDirectory({
      collection: ref.collection,
      directories,
      io,
    });
    throw error;
  }
}

/**
 * Reads one saved build.
 *
 * Refuses a build of another workspace, a leftover lock, and a record that an
 * interrupted save left uncertain.
 */
export async function readBuild(
  options: Readonly<{
    scope: WorkspaceScope;
    buildId: string;
    io?: Readonly<RecordIo>;
  }>,
): Promise<SavedBuild> {
  const io = createEffectiveRecordIo(options.io);
  const ref = createBuildRef(options);
  try {
    const { recordDirectory } = await assertRecordDirectoryChain({ ref, io });
    await assertCleanRecordEntries({
      ref,
      recordDirectory,
      allowLock: false,
      io,
    });
    return await _readBuildFile({ ref, io });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      throw new Error(`No saved build ${ref.id} exists. ${ref.remedy}`, {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Replaces a build's record, provided that its file is still exactly the one in
 * `expected`.
 *
 * What the build started from cannot change: its plan, workspace, checks, and
 * first Git state.
 */
export async function updateBuild(
  options: Readonly<{
    scope: WorkspaceScope;
    expectedBuild: SavedBuild;
    nextRecord: BuildRecord;
    io?: Readonly<RecordIo>;
  }>,
): Promise<SavedBuild> {
  const { scope, expectedBuild: expected } = options;
  const io = createEffectiveRecordIo(options.io);
  const ref = createBuildRef({ scope, buildId: expected.record.buildId });
  const encoded = _encodeBuild({ ref, record: options.nextRecord });
  return withRecordLock({
    ref,
    io,
    run: async (lock) => {
      const currentBuild = await _readBuildFile({ ref, io });
      if (
        !arePinnedFileRefsEqual({ left: currentBuild.pin, right: expected.pin })
      ) {
        throw new Error(
          `Build ${ref.id} was changed by another command since it was read. Read it again before saving.`,
        );
      }
      if (
        !isDeepStrictEqual(
          _pickPinnedFields(currentBuild.record),
          _pickPinnedFields(encoded.record),
        )
      ) {
        throw new Error(
          `Build ${ref.id} cannot change its plan, checks, creation time or first Git state.`,
        );
      }
      return _replaceBuildFile({ ref, lock, encoded, io });
    },
  });
}
