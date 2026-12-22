import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, rm, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";
import {
  CHECKPOINT_MANIFEST_SCHEMA,
  type CheckpointManifest,
  type PrivateRunStorage,
  type PublishedManifest,
  type PublishManifestOptions,
} from "../checkpoint.types.ts";
import {
  assertPrivateRegularFileStats,
  assertValidStorageId,
  generateStorageHexId,
} from "./storageHelpers.ts";

const _PRIVATE_FILE_MODE = 0o600;
const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/** Removes an unpublished temporary manifest file without throwing. */
async function _unlinkQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Best-effort cleanup of unpublished temporary manifest file.
  }
}

/** Closes any still-open handle and unlinks a failed temporary manifest. */
async function _cleanupTempManifestAttempt(
  options: Readonly<{
    temporaryHandle: FileHandle | undefined;
    temporaryPath: string;
    wasCreated: boolean;
  }>,
): Promise<void> {
  if (options.temporaryHandle !== undefined) {
    await options.temporaryHandle.close().catch(() => {
      return undefined;
    });
  }
  if (options.wasCreated) {
    await _unlinkQuietly(options.temporaryPath);
  }
}

/** Writes, syncs, stats, and closes an exclusive temporary manifest file. */
async function _writeExclusiveTempManifest(
  options: Readonly<{
    temporaryPath: string;
    payload: Buffer;
    openFn?: typeof open;
  }>,
): Promise<FileIdentity> {
  const openFunction = options.openFn ?? open;
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let temporaryHandle: FileHandle | undefined;
  let wasCreated = false;
  try {
    temporaryHandle = await openFunction(
      options.temporaryPath,
      openFlags,
      _PRIVATE_FILE_MODE,
    );
    wasCreated = true;
    await temporaryHandle.writeFile(options.payload);
    await temporaryHandle.sync();
    const tempStats = await temporaryHandle.stat({ bigint: true });
    const identity = assertPrivateRegularFileStats({
      stats: tempStats,
      label: "checkpoint manifest temp file",
      expectedSize: BigInt(options.payload.byteLength),
    });
    const handleToClose = temporaryHandle;
    temporaryHandle = undefined;
    await handleToClose.close();
    return identity;
  } catch (error: unknown) {
    await _cleanupTempManifestAttempt({
      temporaryHandle,
      temporaryPath: options.temporaryPath,
      wasCreated,
    });
    throw error;
  }
}

/**
 * Validates and atomically publishes `manifest.json` exclusively at `0600`,
 * returning its verified `(dev, ino)` identity and SHA-256 digest.
 *
 * Called by `capture` once all captured file blobs have been written cleanly.
 */
export async function publishManifestAtomically(
  options: Readonly<PublishManifestOptions>,
): Promise<PublishedManifest> {
  const { runDirectory, manifest, generateId = generateStorageHexId } = options;
  const validated = CHECKPOINT_MANIFEST_SCHEMA.parse(manifest);
  const payload = Buffer.from(`${JSON.stringify(validated, undefined, 2)}\n`);
  const temporaryId = assertValidStorageId({
    identifier: generateId(),
    label: "manifest",
  });
  const temporaryPath = join(runDirectory, `.manifest-${temporaryId}.tmp`);
  const manifestPath = join(runDirectory, "manifest.json");
  let wasTemporaryCreated = false;
  try {
    // Write exclusive temp file and hard-link into place without overwrite.
    const identity = await _writeExclusiveTempManifest({
      temporaryPath,
      payload,
      openFn: options.openFn,
    });
    wasTemporaryCreated = true;
    await link(temporaryPath, manifestPath);
    await unlink(temporaryPath);
    wasTemporaryCreated = false;
    const publishedStats = await lstat(manifestPath, { bigint: true });
    assertPrivateRegularFileStats({
      stats: publishedStats,
      label: "checkpoint manifest",
      expectedIdentity: identity,
      expectedSize: BigInt(payload.byteLength),
    });
    return {
      identity,
      sha256: createHash("sha256").update(payload).digest("hex"),
    };
  } catch (error: unknown) {
    if (wasTemporaryCreated) {
      await _unlinkQuietly(temporaryPath);
    }
    throw new Error("Failed to publish checkpoint manifest.", { cause: error });
  }
}

/**
 * Reads and Zod-validates `manifest.json` from `runDirectory` without
 * following symlinks.
 *
 * Used by checkpoint unit and CLI integration tests to verify stored manifests.
 */
export async function readCheckpointManifest(
  runDirectory: string,
): Promise<CheckpointManifest> {
  const manifestPath = join(runDirectory, "manifest.json");
  const fileHandle = await open(
    manifestPath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  try {
    const stats = await fileHandle.stat({ bigint: true });
    if (!stats.isFile() || stats.size > BigInt(_MAX_MANIFEST_BYTES)) {
      throw new Error("Checkpoint manifest is not a bounded regular file.");
    }
    const rawContent = await fileHandle.readFile("utf8");
    const parsedJson: unknown = JSON.parse(rawContent);
    return CHECKPOINT_MANIFEST_SCHEMA.parse(parsedJson);
  } finally {
    await fileHandle.close();
  }
}

/**
 * Removes a newly created run directory when `capture` fails before publishing
 * its manifest.
 *
 * Called by `capture` in its error cleanup path.
 */
export async function cleanupFailedRunDirectory(
  storage: Readonly<PrivateRunStorage>,
): Promise<void> {
  try {
    const stats = await lstat(storage.runDirectory, { bigint: true });
    const liveIdentity: FileIdentity = { dev: stats.dev, ino: stats.ino };
    if (
      stats.isDirectory() &&
      !stats.isSymbolicLink() &&
      areIdentitiesEqual({
        left: liveIdentity,
        right: storage.runDirectoryIdentity,
      })
    ) {
      await rm(storage.runDirectory, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors after capture already failed.
  }
}
