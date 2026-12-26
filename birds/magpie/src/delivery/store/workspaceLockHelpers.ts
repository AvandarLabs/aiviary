import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { readBoundedPrivateFile } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { decodeStrictJsonObject } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import {
  PRIVATE_FILE_MODE,
  RECORD_ID_PATTERN,
} from "../../privateRecords/privateRecords.constants.ts";
import type {
  EffectiveRecordIo,
  RecordIo,
} from "../../privateRecords/privateRecords.types.ts";
import {
  ensurePrivateCollectionRoot,
  writeAllFileBytes,
} from "../../privateRecords/recordDirectoryHelpers.ts";
import { createEffectiveRecordIo } from "../../privateRecords/recordPrimitivesHelpers.ts";
import { createBuildRef } from "./storeHelpers.ts";

const _MAX_LOCK_BYTES = 1024;
const _MAX_ATTEMPTS = 5;
const _RETRY_DELAY_MS = 25;

const _LOCK_OWNER_SCHEMA = z.strictObject({
  version: z.literal(1),
  buildId: z.string().regex(RECORD_ID_PATTERN),
  processId: z.int().positive(),
});

type LockOwner = z.infer<typeof _LOCK_OWNER_SCHEMA>;

type ProcessProbe = (processId: number) => boolean;

type LockContext = { lockPath: string; io: EffectiveRecordIo };

type AcquireLockOptions = LockContext & {
  owner: LockOwner;
  isProcessAlive: ProcessProbe;
  attempt?: number;
};

/** What stands in the way of a new lock. Neither field means nothing does. */
type LockObstacle = { liveOwner?: LockOwner; failure?: unknown };

type WithWorkspaceBuildLockOptions<TResult> = {
  scope: WorkspaceScope;
  buildId: string;
  /** Process that holds the lock, normally the caller's own. */
  processId: number;
  /** Replaces the real process check in tests. */
  isProcessAlive?: ProcessProbe;
  run: () => Promise<TResult>;
  io?: Readonly<RecordIo>;
};

/**
 * Returns `false` only when no process has this ID.
 *
 * Signal 0 sends nothing. A process of another user counts as alive.
 */
function _isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error: unknown) {
    return getErrnoCodeFromError(error) !== "ESRCH";
  }
}

/** Creates an error that carries its own recovery advice. */
function _createLockError(
  options: Readonly<{ message: string; fix: string; cause?: unknown }>,
): Error & { fix: string } {
  const { message, fix, cause } = options;
  return Object.assign(new Error(message, { cause }), { fix });
}

/** Builds the name of the one lock that a workspace directory has. */
function _buildLockFileName(identity: Readonly<FileIdentity>): string {
  const hash = createHash("sha256")
    .update(`${identity.dev}:${identity.ino}`)
    .digest("hex");
  return `.workspace-${hash}.lock`;
}

/** Reads the identity of an open file. */
async function _readHandleIdentity(handle: FileHandle): Promise<FileIdentity> {
  const { dev, ino } = await handle.stat({ bigint: true });
  return { dev, ino };
}

/** Closes a handle whose file no longer matters. */
async function _closeQuietly(handle: FileHandle): Promise<void> {
  await handle.close().catch(() => {
    return undefined;
  });
}

/**
 * Creates the lock exclusively, or returns `undefined` if one exists.
 *
 * The handle stays open for as long as the lock is held. An open file keeps its
 * inode number, so a later lock can never be mistaken for this one.
 */
async function _tryCreateLock(
  options: Readonly<AcquireLockOptions>,
): Promise<FileHandle | undefined> {
  const { lockPath, owner, io } = options;
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let handle: FileHandle;
  try {
    handle = await io.open(lockPath, openFlags, PRIVATE_FILE_MODE);
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      return undefined;
    }
    throw error;
  }
  try {
    await writeAllFileBytes({
      collection: "builds",
      fileHandle: handle,
      payload: Buffer.from(`${JSON.stringify(owner)}\n`, "utf8"),
    });
    await handle.sync();
    return handle;
  } catch (error: unknown) {
    await io.unlink(lockPath).catch(() => {
      return undefined;
    });
    await _closeQuietly(handle);
    throw error;
  }
}

/** Reads and validates who holds the lock with the given identity. */
async function _readLockOwner(
  options: Readonly<LockContext & { identity: FileIdentity }>,
): Promise<LockOwner> {
  const { rawBytes } = await readBoundedPrivateFile({
    filePath: options.lockPath,
    label: "workspace lock",
    maxBytes: _MAX_LOCK_BYTES,
    expectedIdentity: options.identity,
    io: options.io,
  });
  return _LOCK_OWNER_SCHEMA.parse(
    decodeStrictJsonObject({ rawBytes, label: "workspace lock" }),
  );
}

/**
 * Removes a dead process's lock, unless another file took its place.
 *
 * The claim is a second name for whatever file is at the lock path. `link`
 * never overwrites, so only one process at a time can claim the dead lock, and
 * only that process removes it. Renaming the lock instead could move away a new
 * one, and a third process could then create its own.
 */
async function _removeDeadLock(
  options: Readonly<LockContext & { identity: FileIdentity }>,
): Promise<void> {
  const { lockPath, identity, io } = options;
  const claimPath = `${lockPath}.${identity.ino}.claim`;
  await io.link(lockPath, claimPath);
  try {
    const claimed = await io.lstat(claimPath, { bigint: true });
    if (areIdentitiesEqual({ left: claimed, right: identity })) {
      await io.unlink(lockPath);
    }
  } finally {
    await io.unlink(claimPath);
  }
}

/** Removes the existing lock if its process is dead, or says what it met. */
async function _clearDeadLock(
  options: Readonly<AcquireLockOptions>,
): Promise<LockObstacle> {
  const { lockPath, isProcessAlive, io } = options;
  const openFlags =
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  let handle: FileHandle | undefined;
  try {
    // Kept open so that no other file can get the same inode number meanwhile.
    handle = await io.open(lockPath, openFlags);
    const identity = await _readHandleIdentity(handle);
    const owner = await _readLockOwner({ lockPath, identity, io });
    if (isProcessAlive(owner.processId)) {
      return { liveOwner: owner };
    }
    await _removeDeadLock({ lockPath, identity, io });
    return {};
  } catch (error: unknown) {
    return { failure: error };
  } finally {
    if (handle !== undefined) {
      await _closeQuietly(handle);
    }
  }
}

/**
 * Creates the lock, taking over one whose process is dead.
 *
 * Another process may be writing, removing or replacing the lock right now, so
 * any failure gets a few short retries before the lock is refused.
 */
async function _acquireLock(
  options: Readonly<AcquireLockOptions>,
): Promise<FileHandle> {
  const { lockPath, attempt = 1 } = options;
  const handle = await _tryCreateLock(options);
  if (handle !== undefined) {
    return handle;
  }
  const { liveOwner, failure } = await _clearDeadLock(options);
  if (liveOwner !== undefined) {
    const { buildId, processId } = liveOwner;
    throw _createLockError({
      message: `Build ${buildId} (process ${processId}) is already working in this folder. Its lock is ${lockPath}.`,
      fix: `Wait for that build to finish, then retry the same command. If process ${processId} is not a Magpie build, delete the lock file first.`,
    });
  }
  if (attempt === _MAX_ATTEMPTS) {
    throw _createLockError({
      message: `The workspace lock ${lockPath} cannot be read or taken over.`,
      fix: "If no Magpie build is running in this folder, delete the lock file and retry the same command.",
      cause: failure,
    });
  }
  if (failure !== undefined) {
    await wait(_RETRY_DELAY_MS);
  }
  return _acquireLock({ ...options, attempt: attempt + 1 });
}

/** Checks that the lock path still names the file behind `handle`. */
async function _isLockStillHeld(
  options: Readonly<LockContext & { handle: FileHandle }>,
): Promise<boolean> {
  const identity = await _readHandleIdentity(options.handle);
  try {
    const currentStats = await options.io.lstat(options.lockPath, {
      bigint: true,
    });
    return areIdentitiesEqual({ left: currentStats, right: identity });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Removes the held lock, or fails if the path no longer names it. */
async function _releaseLock(
  options: Readonly<LockContext & { handle: FileHandle; buildId: string }>,
): Promise<void> {
  const { lockPath, handle, buildId, io } = options;
  try {
    if (!(await _isLockStillHeld(options))) {
      throw _createLockError({
        message: `The workspace lock ${lockPath} was removed or replaced while build ${buildId} was running.`,
        fix: "Another build may have changed the same files. Check them before you continue.",
      });
    }
    await io.unlink(lockPath);
  } finally {
    await _closeQuietly(handle);
  }
}

/**
 * Checks whether a live process is working on this build right now.
 *
 * It only reads, so asking about a build changes nothing. A lock that cannot be
 * read may belong to a build that is just starting or ending, so the build then
 * counts as running.
 */
export async function isBuildRunning(
  options: Readonly<{
    scope: WorkspaceScope;
    buildId: string;
    isProcessAlive?: ProcessProbe;
    io?: Readonly<RecordIo>;
  }>,
): Promise<boolean> {
  const { scope, buildId, isProcessAlive = _isProcessAlive } = options;
  const io = createEffectiveRecordIo(options.io);
  const lockPath = join(
    scope.birdHome,
    createBuildRef({ scope, buildId }).collection,
    _buildLockFileName(scope.cwdIdentity),
  );
  try {
    const identity = await io.lstat(lockPath, { bigint: true });
    const owner = await _readLockOwner({ lockPath, identity, io });
    return owner.buildId === buildId && isProcessAlive(owner.processId);
  } catch (error: unknown) {
    return getErrnoCodeFromError(error) !== "ENOENT";
  }
}

/**
 * Runs `run` while this process holds the workspace's only build lock.
 *
 * The lock belongs to the directory itself, so the same folder reached by
 * another path has the same lock. A lock whose process no longer exists is
 * taken over. Any other lock is refused with the holder and the lock path,
 * because a process ID in use proves nothing about which program has it.
 */
export async function withWorkspaceBuildLock<TResult>(
  options: Readonly<WithWorkspaceBuildLockOptions<TResult>>,
): Promise<TResult> {
  const { scope, buildId, isProcessAlive = _isProcessAlive, run } = options;
  const io = createEffectiveRecordIo(options.io);
  const owner = _LOCK_OWNER_SCHEMA.parse({
    version: 1,
    buildId,
    processId: options.processId,
  });
  const { collectionDirectory } = await ensurePrivateCollectionRoot({
    ref: createBuildRef({ scope, buildId }),
    io,
  });
  const lockPath = join(
    collectionDirectory,
    _buildLockFileName(scope.cwdIdentity),
  );
  const handle = await _acquireLock({ lockPath, owner, isProcessAlive, io });
  let result: TResult;
  try {
    result = await run();
  } catch (error: unknown) {
    await _releaseLock({ lockPath, handle, buildId, io }).catch(() => {
      return undefined;
    });
    throw error;
  }
  await _releaseLock({ lockPath, handle, buildId, io });
  return result;
}
