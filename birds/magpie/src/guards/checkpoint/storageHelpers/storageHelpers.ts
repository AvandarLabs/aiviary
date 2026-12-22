import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
} from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { Workspace } from "../../safety/safety.types.ts";
import type {
  CreateStorageOptions,
  OpenBlobOptions,
  PrivateRunStorage,
} from "../checkpoint.types.ts";
import { assertPrivateRealDirectory } from "./privateDirectoryHelpers.ts";

export {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
  assertValidatedPrivateRunDirectory,
  type PrivateStorageIo,
  type ValidatedPrivateRunDirectory,
} from "./privateDirectoryHelpers.ts";

const _DEFAULT_COLLISION_ATTEMPTS = 8;
const _PRIVATE_DIR_MODE = 0o700;
const _PRIVATE_FILE_MODE = 0o600;
const _SAFE_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/**
 * Generates a 32-character lowercase hexadecimal storage identifier.
 *
 * Used by `createPrivateRunStorage`, `openExclusivePrivateBlob`, and
 * `publishManifestAtomically` as their default identifier generator.
 */
export function generateStorageHexId(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Validates a generated storage identifier to prevent traversal or bad names.
 *
 * Used by private run storage and atomic manifest writers.
 */
export function assertValidStorageId(
  options: Readonly<{ identifier: string; label: string }>,
): string {
  if (!_SAFE_ID_PATTERN.test(options.identifier)) {
    throw new Error(`Invalid ${options.label} identifier.`);
  }
  return options.identifier;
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
    generateId = generateStorageHexId,
    maxAttempts = _DEFAULT_COLLISION_ATTEMPTS,
  } = options;
  const guardsDirectory = await _ensureSafeGuardsDirectory(workspace);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const runId = assertValidStorageId({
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
    generateId = generateStorageHexId,
    maxAttempts = _DEFAULT_COLLISION_ATTEMPTS,
  } = options;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const blobId = assertValidStorageId({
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
