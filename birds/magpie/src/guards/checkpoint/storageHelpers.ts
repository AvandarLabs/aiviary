import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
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
import { basename, dirname, join } from "node:path";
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
  type PublishedManifest,
  type PublishManifestOptions,
} from "./checkpoint.types.ts";

const _DEFAULT_COLLISION_ATTEMPTS = 8;
const _PRIVATE_DIR_MODE = 0o700;
const _PRIVATE_FILE_MODE = 0o600;
const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const _SAFE_ID_PATTERN = /^[0-9a-f]{16,64}$/;
const _RUN_DIRECTORY_NAME_PATTERN = /^run-[0-9a-f]{16,64}$/;

/** Optional filesystem probes injected for private guard storage checks. */
export type PrivateStorageIo = {
  lstat?: typeof lstat;
  realpath?: typeof realpath;
};

/** Verified identities for a private `<birdHome>/guards/run-<id>/` chain. */
export type ValidatedPrivateRunDirectory = {
  birdHome: string;
  guardsDirectory: string;
  guardsDirectoryIdentity: FileIdentity;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
};

type AssertPrivateDirectoryOptions = {
  directoryPath: string;
  label: string;
  expectedIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

type AssertPrivateRegularFileStatsOptions = {
  stats: BigIntStats;
  label: string;
  expectedIdentity?: Readonly<FileIdentity>;
  expectedSize?: bigint;
};

type AssertSafePrivateGuardsDirectoryOptions = {
  workspace: Workspace;
  birdHome: string;
  expectedGuardsIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

type AssertValidatedPrivateRunDirectoryOptions = {
  workspace: Workspace;
  runDirectory: string;
  expectedRunDirectoryIdentity: Readonly<FileIdentity>;
  expectedGuardsIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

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

/**
 * Verifies that `directoryPath` is a real, owned, canonical `0700` directory
 * and optionally matches `expectedIdentity`.
 *
 * Shared by checkpoint creation, evidence ledger I/O, and spill verification.
 */
export async function assertPrivateRealDirectory(
  options: Readonly<AssertPrivateDirectoryOptions>,
): Promise<FileIdentity> {
  const lstatFunction = options.io?.lstat ?? lstat;
  const realpathFunction = options.io?.realpath ?? realpath;
  const stats = await lstatFunction(options.directoryPath, { bigint: true });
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
  const canonicalPath = await realpathFunction(options.directoryPath);
  if (canonicalPath !== options.directoryPath) {
    throw new Error(`Unsafe ${options.label}: canonical path drifted.`);
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    options.expectedIdentity !== undefined &&
    !areIdentitiesEqual({ left: identity, right: options.expectedIdentity })
  ) {
    throw new Error(`Unsafe ${options.label}: directory identity drifted.`);
  }
  return identity;
}

/**
 * Verifies stat metadata for a private `0600` single-link regular file owned
 * by the current user, with optional identity and exact byte-size checks.
 *
 * Used by evidence ledger writers, readers, and spill/manifest checks.
 */
export function assertPrivateRegularFileStats(
  options: Readonly<AssertPrivateRegularFileStatsOptions>,
): FileIdentity {
  const { stats, label, expectedIdentity, expectedSize } = options;
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Unsafe ${label}: must be a regular file.`);
  }
  if (stats.nlink !== 1n) {
    throw new Error(`Unsafe ${label}: expected a single hard link.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${label}: unexpected file owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if (modeBits !== _PRIVATE_FILE_MODE) {
    throw new Error(`Unsafe ${label}: file permissions must be 0600.`);
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    expectedIdentity !== undefined &&
    !areIdentitiesEqual({ left: identity, right: expectedIdentity })
  ) {
    throw new Error(`Unsafe ${label}: file identity mismatch.`);
  }
  if (expectedSize !== undefined && stats.size !== expectedSize) {
    throw new Error(`Unsafe ${label}: unexpected byte count.`);
  }
  return identity;
}

/** Verifies canonical owned `birdHome` matches captured `birdHomeIdentity`. */
async function _assertOwnedBirdHome(
  options: Readonly<{
    workspace: Workspace;
    io?: Readonly<PrivateStorageIo>;
  }>,
): Promise<string> {
  const lstatFunction = options.io?.lstat ?? lstat;
  const canonicalBirdHome = await getSafeRealDirectoryFromPath({
    path: options.workspace.birdHome,
    label: "birdHome",
  });
  if (canonicalBirdHome !== options.workspace.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const homeStats = await lstatFunction(canonicalBirdHome, { bigint: true });
  if (homeStats.isSymbolicLink() || !homeStats.isDirectory()) {
    throw new Error("Unsafe birdHome: must be a real directory.");
  }
  if (typeof process.getuid === "function") {
    if (homeStats.uid !== BigInt(process.getuid())) {
      throw new Error("Unsafe birdHome: unexpected directory owner.");
    }
  }
  if (
    !areIdentitiesEqual({
      left: { dev: homeStats.dev, ino: homeStats.ino },
      right: options.workspace.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
  return canonicalBirdHome;
}

/** Verifies `guards` resides outside `launchRoot` and is a private 0700 dir. */
async function _assertSafePrivateGuardsDirectory(
  options: Readonly<AssertSafePrivateGuardsDirectoryOptions>,
): Promise<{ guardsDirectory: string; guardsDirectoryIdentity: FileIdentity }> {
  const guardsDirectory = join(options.birdHome, "guards");
  if (
    isPathWithin({
      parent: options.workspace.launchRoot,
      child: guardsDirectory,
      isCaseInsensitive: options.workspace.isCaseInsensitive,
    })
  ) {
    throw new Error("Unsafe guard storage: cannot reside inside launch root.");
  }
  const guardsDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
    expectedIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
  return { guardsDirectory, guardsDirectoryIdentity };
}

/**
 * Validates canonical owned `birdHome`, private `0700` `<birdHome>/guards`,
 * and the captured private `0700` `<guards>/run-<id>` directory identities.
 *
 * Called before and after private evidence ledger I/O.
 */
export async function assertValidatedPrivateRunDirectory(
  options: Readonly<AssertValidatedPrivateRunDirectoryOptions>,
): Promise<ValidatedPrivateRunDirectory> {
  const birdHome = await _assertOwnedBirdHome({
    workspace: options.workspace,
    io: options.io,
  });
  const { guardsDirectory, guardsDirectoryIdentity } =
    await _assertSafePrivateGuardsDirectory({
      workspace: options.workspace,
      birdHome,
      expectedGuardsIdentity: options.expectedGuardsIdentity,
      io: options.io,
    });
  if (
    dirname(options.runDirectory) !== guardsDirectory ||
    !_RUN_DIRECTORY_NAME_PATTERN.test(basename(options.runDirectory))
  ) {
    throw new Error(
      "Unsafe run directory: must reside directly under bird guards.",
    );
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: options.runDirectory,
    label: "run directory",
    expectedIdentity: options.expectedRunDirectoryIdentity,
    io: options.io,
  });
  return {
    birdHome,
    guardsDirectory,
    guardsDirectoryIdentity,
    runDirectory: options.runDirectory,
    runDirectoryIdentity,
  };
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
  await assertPrivateRealDirectory({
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
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "run directory",
  });
  const filesDirectory = join(runDirectory, "files");
  await mkdir(filesDirectory, { mode: _PRIVATE_DIR_MODE });
  await assertPrivateRealDirectory({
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
    if (temporaryHandle !== undefined) {
      await temporaryHandle.close().catch(() => {
        return undefined;
      });
    }
    if (wasCreated) {
      await _unlinkQuietly(options.temporaryPath);
    }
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
  const { runDirectory, manifest, generateId = _generateHexId } = options;
  const validated = CHECKPOINT_MANIFEST_SCHEMA.parse(manifest);
  const payload = Buffer.from(`${JSON.stringify(validated, undefined, 2)}\n`);
  const temporaryId = _assertValidStorageId({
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
