import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getErrorCode } from "../shared/fsNoFollow.ts";

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

/**
 * Reads an existing non-symlink regular file safely, returning `undefined`
 * on ENOENT.
 *
 * @param filePath Target file path.
 * @param label Safe diagnostic label.
 * @returns File bytes or `undefined` when absent.
 */
export async function readOptionalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer | undefined> {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Writes `bytes` atomically to `dir/fileName` via an exclusive `0600` temp
 * file, `fsync`, and `rename`.
 *
 * @param dir Canonical private destination directory.
 * @param fileName Basename of the target file.
 * @param bytes Bytes to persist.
 */
export async function writeAtomicPrivateFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const targetPath = join(dir, fileName);
  const existing = await lstat(targetPath).catch((error: unknown) => {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  ) {
    throw new Error(
      `Refusing to overwrite non-regular evidence file ${fileName}.`,
    );
  }
  const tmpPath = join(
    dir,
    `.tmp-${fileName}-${randomBytes(12).toString("hex")}`,
  );
  const handle = await open(tmpPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmpPath, targetPath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Ensures `canonicalOut` exists as a non-symlink directory with mode `0700`.
 *
 * @param canonicalOut Canonical destination directory path.
 * @param exists Whether the directory already existed before this call.
 */
export async function ensurePrivateOutDir(
  canonicalOut: string,
  exists: boolean,
): Promise<void> {
  if (!exists) {
    await mkdir(canonicalOut, { recursive: true, mode: 0o700 });
  }
  const stats = await lstat(canonicalOut);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Evidence destination must be a regular directory.");
  }
  const canonical = await realpath(canonicalOut);
  if (canonical !== canonicalOut) {
    throw new Error("Evidence destination traversed an unexpected symlink.");
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error("Evidence destination directory must have mode 0700.");
  }
}
