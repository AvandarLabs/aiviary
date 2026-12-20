import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

/** Returns true when `value` is a non-null, non-array plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts an errno string `code` from an unknown thrown error. */
export function getErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const code = error["code"];
  return typeof code === "string" ? code : undefined;
}

/** Reads a non-symlink regular file safely without reopening its path. */
export async function readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const stats = await lstat(filePath);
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
      throw new Error(`${label} changed or is not a regular file.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Returns true when `targetPath` exists (without following symlinks). */
export async function pathExistsNoFollow(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Verifies `dirPath` is an existing canonical non-symlink directory. */
export async function assertCanonicalDirectory(
  dirPath: string,
  label: string,
): Promise<string> {
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return canonical;
}

/** Converts a relative path strictly inside `root` to POSIX `/` separators. */
export function toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`Path escapes workspace root: ${rel}`);
  }
  return rel.split(sep).join("/");
}

/** Returns true if two canonical paths are equal or one contains the other. */
export function pathsOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    left.startsWith(`${right}${sep}`) ||
    right.startsWith(`${left}${sep}`)
  );
}

/**
 * Builds the private sibling runtime directory associated with a canonical
 * campaign archive path (strictly outside `canonicalOut`).
 *
 * @param canonicalOut Canonical path to the campaign evidence archive.
 * @returns Path to the private sibling runtime/cache directory.
 */
export function makeSiblingRuntimeDirFromOut(canonicalOut: string): string {
  return join(
    dirname(canonicalOut),
    `.${basename(canonicalOut)}.magpie-runtime`,
  );
}

/** Writes mode-0600 bytes atomically via an exclusive sibling temp file. */
export async function writeAtomicPrivateFile(
  targetPath: string,
  content: string | Uint8Array,
): Promise<void> {
  const parentDir = dirname(targetPath);
  const tempPath = join(
    parentDir,
    `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  const handle = await open(tempPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, targetPath);
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}
