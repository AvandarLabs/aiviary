import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rm,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
} from "../safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import {
  CHECKPOINT_MANIFEST_SCHEMA,
  type CheckpointManifest,
  type CreateStorageOptions,
  type OpenBlobOptions,
  type PrivateRunStorage,
  type PublishManifestOptions,
} from "./checkpoint.types.ts";

const _DEFAULT_COLLISION_ATTEMPTS = 8;
const _PRIVATE_DIR_MODE = 0o700;
const _PRIVATE_FILE_MODE = 0o600;
const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const _SAFE_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/** Generates a 32-character lowercase hexadecimal identifier. */
function _generateHexId(): string {
  return randomBytes(16).toString("hex");
}

/** Validates a generated identifier to prevent path traversal or bad names. */
function _assertValidStorageId(
  options: Readonly<{ identifier: string; label: string }>,
): string {
  if (!_SAFE_ID_PATTERN.test(options.identifier)) {
    throw new Error(`Invalid ${options.label} identifier.`);
  }
  return options.identifier;
}

/** Verifies a directory is real, owned, private (0700), and canonical. */
async function _assertPrivateRealDirectory(
  options: Readonly<{ directoryPath: string; label: string }>,
): Promise<FileIdentity> {
  const stats = await lstat(options.directoryPath, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${options.label}: must be a real directory.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${options.label}: unexpected directory owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(
      `Unsafe ${options.label}: directory permissions must be 0700.`,
    );
  }
  if ((await realpath(options.directoryPath)) !== options.directoryPath) {
    throw new Error(`Unsafe ${options.label}: canonical path drifted.`);
  }
  return { dev: stats.dev, ino: stats.ino };
}

/** Ensures `<birdHome>/guards` exists safely outside `launchRoot` at 0700. */
async function _ensureSafeGuardsDirectory(
  workspace: Readonly<Workspace>,
): Promise<string> {
  const validatedHome = await getSafeRealDirectoryFromPath({
    path: workspace.birdHome,
    label: "birdHome",
  });
  const homeStats = await lstat(validatedHome, { bigint: true });
  if (
    !areIdentitiesEqual({
      left: { dev: homeStats.dev, ino: homeStats.ino },
      right: workspace.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
  const guardsDirectory = join(validatedHome, "guards");
  if (
    isPathWithin({
      parent: workspace.launchRoot,
      child: guardsDirectory,
      isCaseInsensitive: workspace.isCaseInsensitive,
    })
  ) {
    throw new Error("Unsafe guard storage: cannot reside inside launch root.");
  }
  try {
    await mkdir(guardsDirectory, { mode: _PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw new Error("Failed to create private guards directory.", {
        cause: error,
      });
    }
  }
  await _assertPrivateRealDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
  });
  return guardsDirectory;
}

/** Attempts one exclusive `<guards>/run-<id>/` and `files/` creation. */
async function _tryCreateRunDirectoryAttempt(
  options: Readonly<{ guardsDirectory: string; runId: string }>,
): Promise<PrivateRunStorage | undefined> {
  const runDirectory = join(options.guardsDirectory, `run-${options.runId}`);
  try {
    await mkdir(runDirectory, { mode: _PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      return undefined;
    }
    throw new Error("Failed to create exclusive run directory.", {
      cause: error,
    });
  }
  const runDirectoryIdentity = await _assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "run directory",
  });
  const filesDirectory = join(runDirectory, "files");
  await mkdir(filesDirectory, { mode: _PRIVATE_DIR_MODE });
  await _assertPrivateRealDirectory({
    directoryPath: filesDirectory,
    label: "files directory",
  });
  return {
    guardsDirectory: options.guardsDirectory,
    runDirectory,
    runDirectoryIdentity,
    filesDirectory,
  };
}

/**
 * Creates a unique private `<birdHome>/guards/run-<id>/` tree outside launch
 * with `0700` permissions and rejects symlinked or unsafe existing storage.
 *
 * Called by `capture` and shell/checkpoint test fixtures.
 */
export async function createPrivateRunStorage(
  options: Readonly<CreateStorageOptions>,
): Promise<PrivateRunStorage> {
  const {
    workspace,
    generateId = _generateHexId,
    maxAttempts = _DEFAULT_COLLISION_ATTEMPTS,
  } = options;
  const guardsDirectory = await _ensureSafeGuardsDirectory(workspace);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const runId = _assertValidStorageId({
      identifier: generateId(),
      label: "run",
    });
    const created = await _tryCreateRunDirectoryAttempt({
      guardsDirectory,
      runId,
    });
    if (created !== undefined) {
      return created;
    }
  }
  throw new Error("Failed to create unique run directory after collisions.");
}

/** Attempts to open one exclusive `0600` blob under `filesDirectory`. */
async function _tryOpenBlobAttempt(
  options: Readonly<{ filesDirectory: string; blobId: string }>,
): Promise<
  { blobId: string; blobPath: string; fileHandle: FileHandle } | undefined
> {
  const blobPath = join(options.filesDirectory, options.blobId);
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let fileHandle: FileHandle;
  try {
    fileHandle = await open(blobPath, openFlags, _PRIVATE_FILE_MODE);
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      return undefined;
    }
    throw new Error("Failed to create exclusive checkpoint blob.", {
      cause: error,
    });
  }
  try {
    const stats = await fileHandle.stat({ bigint: true });
    const permissionBits = Number(stats.mode & 0o777n);
    if (!stats.isFile() || (permissionBits & 0o077) !== 0) {
      throw new Error("Unsafe checkpoint blob file permissions.");
    }
    return { blobId: options.blobId, blobPath, fileHandle };
  } catch (error: unknown) {
    await fileHandle.close();
    throw error;
  }
}

/**
 * Opens a new exclusive `0600` blob file under `filesDirectory` without
 * following symlinks, retrying on identifier collisions.
 *
 * Called by `capture` before copying each captured regular file.
 */
export async function openExclusivePrivateBlob(
  options: Readonly<OpenBlobOptions>,
): Promise<{ blobId: string; blobPath: string; fileHandle: FileHandle }> {
  const {
    filesDirectory,
    generateId = _generateHexId,
    maxAttempts = _DEFAULT_COLLISION_ATTEMPTS,
  } = options;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const blobId = _assertValidStorageId({
      identifier: generateId(),
      label: "blob",
    });
    const opened = await _tryOpenBlobAttempt({ filesDirectory, blobId });
    if (opened !== undefined) {
      return opened;
    }
  }
  throw new Error(
    "Failed to create exclusive checkpoint blob after collisions.",
  );
}

/** Removes an unpublished temporary manifest file without throwing. */
async function _unlinkQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Best-effort cleanup of unpublished temporary manifest file.
  }
}

/**
 * Validates and atomically publishes `manifest.json` exclusively at `0600`.
 *
 * Called by `capture` once all captured file blobs have been written cleanly.
 */
export async function publishManifestAtomically(
  options: Readonly<PublishManifestOptions>,
): Promise<void> {
  const { runDirectory, manifest, generateId = _generateHexId } = options;
  const validated = CHECKPOINT_MANIFEST_SCHEMA.parse(manifest);
  const payload = Buffer.from(`${JSON.stringify(validated, undefined, 2)}\n`);
  const temporaryId = _assertValidStorageId({
    identifier: generateId(),
    label: "manifest",
  });
  const temporaryPath = join(runDirectory, `.manifest-${temporaryId}.tmp`);
  const manifestPath = join(runDirectory, "manifest.json");
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let temporaryHandle: FileHandle | undefined;
  let wasTemporaryCreated = false;
  try {
    // Write to an exclusive temp file and hard-link into place to prevent overwrites.
    temporaryHandle = await open(temporaryPath, openFlags, _PRIVATE_FILE_MODE);
    wasTemporaryCreated = true;
    await temporaryHandle.writeFile(payload);
    await temporaryHandle.close();
    temporaryHandle = undefined;
    await link(temporaryPath, manifestPath);
    await unlink(temporaryPath);
    wasTemporaryCreated = false;
  } catch (error: unknown) {
    if (temporaryHandle !== undefined) {
      await temporaryHandle.close();
    }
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
