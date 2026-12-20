import { randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RUN_ID_SCHEMA } from "../evidence/schemas.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import type {
  AcquireMachineLockOptions,
  MachineLockHandle,
} from "./supervisorTypes.ts";

/** Canonical machine-wide evaluation lock path across all campaign outputs. */
export const DEFAULT_MACHINE_LOCK_PATH = join(
  realpathSync(tmpdir()),
  "avandar-magpie-m2-machine.lock",
);

const LOCK_OPEN_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const LOCK_PAYLOAD_SCHEMA = z.strictObject({
  pid: z.number().int().positive(),
  runId: RUN_ID_SCHEMA,
  token: z.string().regex(/^[0-9a-f]{32}$/),
  acquiredAtUtc: z.string().min(1),
});

/** Per-lock serial queue keeping the next slot blocked until drain finishes. */
const SERIAL_LOCK_QUEUES = new WeakMap<MachineLockHandle, Promise<void>>();

/**
 * Acquires the machine-wide exclusive campaign lock using `O_CREAT | O_EXCL`.
 * Rejects any competing campaign across all output destinations on this host.
 *
 * @param options Lock path override and campaign `runId`.
 * @returns Handle whose `release()` unlinks the lock file.
 */
export async function acquireMachineLock(
  options: Readonly<AcquireMachineLockOptions>,
): Promise<MachineLockHandle> {
  const lockPath = options.lockPath ?? DEFAULT_MACHINE_LOCK_PATH;
  const token = randomBytes(16).toString("hex");
  let handle;
  try {
    handle = await open(lockPath, LOCK_OPEN_FLAGS, 0o600);
  } catch (error: unknown) {
    throw new Error(
      `Machine-wide evaluation lock is already held at ${lockPath}.`,
      { cause: error },
    );
  }
  let wroteLock = false;
  try {
    const payload = `${JSON.stringify({
      pid: process.pid,
      runId: options.runId,
      token,
      acquiredAtUtc: new Date().toISOString(),
    })}\n`;
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    wroteLock = true;
  } finally {
    await handle.close();
    if (!wroteLock) {
      await unlink(lockPath).catch(() => {});
    }
  }
  let released = false;
  return {
    lockPath,
    runId: options.runId,
    token,
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      await unlink(lockPath).catch(() => {});
    },
  };
}

/** Reads a regular lock payload, throwing actionable stale-lock errors. */
async function _readLockPayload(
  lockPath: string,
): Promise<z.infer<typeof LOCK_PAYLOAD_SCHEMA>> {
  try {
    const raw = await readRegularNoFollow(lockPath, "machine lock");
    return LOCK_PAYLOAD_SCHEMA.parse(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new Error(
      `Corrupt or stale machine lock at ${lockPath}; verify no run is active before clearing.`,
    );
  }
}

/**
 * Verifies the machine lock file is either absent (when no lock is held) or
 * still owned by `activeLock`. Never auto-deletes stale or foreign locks.
 *
 * @param lockPath Machine lock file path.
 * @param activeLock Optional currently held lock handle to verify ownership.
 */
export async function assertMachineLockClearOrOwned(
  lockPath = DEFAULT_MACHINE_LOCK_PATH,
  activeLock?: Readonly<MachineLockHandle>,
): Promise<void> {
  const stats = await lstat(lockPath).catch((error: unknown) => {
    return getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (stats === undefined) {
    if (activeLock !== undefined) {
      throw new Error(
        `Machine lock ownership lost: lock disappeared at ${lockPath}.`,
      );
    }
    return;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(
      `Invalid machine lock ownership: ${lockPath} is not a regular file.`,
    );
  }
  const parsed = await _readLockPayload(lockPath);
  if (activeLock === undefined) {
    throw new Error(
      `Stale or active machine lock owned by pid ${parsed.pid} (${parsed.runId}) at ${lockPath}.`,
    );
  }
  if (
    parsed.pid !== process.pid ||
    parsed.runId !== activeLock.runId ||
    parsed.token !== activeLock.token
  ) {
    throw new Error(
      `Machine lock ownership mismatch at ${lockPath}; halting immediately.`,
    );
  }
}

/** Enqueues `work` onto `lock`'s serial queue so slots never overlap drain. */
export async function runSeriallyOnLock<T>(
  lock: MachineLockHandle,
  work: () => Promise<T>,
): Promise<T> {
  const previous = SERIAL_LOCK_QUEUES.get(lock) ?? Promise.resolve();
  let releaseNext: (() => void) | undefined;
  const currentDone = new Promise<void>((resolvePromise) => {
    releaseNext = resolvePromise;
  });
  SERIAL_LOCK_QUEUES.set(
    lock,
    previous.then(() => {
      return currentDone;
    }),
  );
  await previous;
  try {
    return await work();
  } finally {
    releaseNext?.();
  }
}
