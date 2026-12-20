import { lstatSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import type { ResolveDockerMountTempRootOptions } from "../dockerTypes.ts";

/** Returns true iff `value` is a clean absolute path (no NUL/CR/LF/`..`). */
export function isSafeAbsoluteHostPath(value: string): boolean {
  if (value === "" || /[\0\r\n]/.test(value) || !isAbsolute(value)) {
    return false;
  }
  return !value.split(/[/\\]/).includes("..");
}

/** Asserts `dirPath` is an existing canonical non-symlink directory. */
export async function assertCanonicalHostDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (!isSafeAbsoluteHostPath(dirPath)) {
    throw new Error(`${label} must be a non-empty canonical directory path.`);
  }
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

/** Creates or verifies a private `0o700` non-symlink directory. */
export async function ensurePrivateNonSymlinkDir(
  dirPath: string,
): Promise<void> {
  await mkdir(dirPath, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as { code?: unknown })?.code !== "EEXIST") {
      throw error;
    }
  });
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory at ${dirPath}.`);
  }
  await chmod(dirPath, 0o700);
}

/** Gets real user home even when `HOME` is overridden to sterile scratch. */
function _getRealUserHome(): string {
  try {
    const passwdHome = userInfo().homedir;
    if (passwdHome !== "") {
      return passwdHome;
    }
  } catch {
    // Fall back to os.homedir() if passwd lookup is unavailable.
  }
  return homedir();
}

/**
 * Resolves a host temp parent directory guaranteed to be bind-mountable by
 * Docker: on macOS (`darwin`), Colima mounts `$HOME` rather than `/var/folders`
 * or `/tmp`, so temporary Docker bind-mount directories live under
 * `~/.cache/avandar-magpie-docker-tmp`. Uses `os.userInfo().homedir` so sterile
 * `HOME` overrides in native tool children still resolve under `/Users/<user>`.
 * On Linux, `os.tmpdir()` is used.
 *
 * @param options Optional platform/home/tmpdir overrides for testing.
 * @returns Absolute parent directory path for Docker bind-mount temp dirs.
 */
export function getDockerMountTempRootFromEnv(
  options: Readonly<ResolveDockerMountTempRootOptions> = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return join(
      options.home ?? _getRealUserHome(),
      ".cache",
      "avandar-magpie-docker-tmp",
    );
  }
  return options.osTmpDir ?? tmpdir();
}

/**
 * Resolves `targetPath` via `realpathSync`, walking to nearest existing dir.
 */
function _canonicalizeExistingOrAncestorSync(
  targetPath: string,
  trailingSegments: readonly string[] = [],
): string {
  try {
    const resolved = realpathSync(targetPath);
    return trailingSegments.length === 0
      ? resolved
      : join(resolved, ...trailingSegments);
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
    const parent = dirname(targetPath);
    if (parent === targetPath) {
      return trailingSegments.length === 0
        ? targetPath
        : join(targetPath, ...trailingSegments);
    }
    return _canonicalizeExistingOrAncestorSync(parent, [
      basename(targetPath),
      ...trailingSegments,
    ]);
  }
}

/** Rejects a symlink or non-directory at the dedicated macOS cache leaf. */
function _assertNonSymlinkDarwinMountRootSync(lexicalRoot: string): void {
  const stats = (() => {
    try {
      return lstatSync(lexicalRoot);
    } catch (error: unknown) {
      if (getErrorCode(error) === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  })();
  if (stats !== undefined && (stats.isSymbolicLink() || !stats.isDirectory())) {
    throw new Error(
      `Dedicated macOS Docker mount temp root must be a regular non-symlink directory: ${lexicalRoot}`,
    );
  }
}

/**
 * Resolves one canonical, non-symlink host temp root for Docker bind mounts
 * (resolving symlinked parents such as `/tmp` -> `/private/tmp` or overridden
 * Linux `TMPDIR`, while rejecting any symlink at the dedicated macOS cache
 * leaf) so parent and sterile child processes share the exact same staging
 * mount root.
 *
 * @param options Optional platform/home/tmpdir overrides for testing.
 * @returns Canonical absolute parent directory path.
 */
export function getCanonicalDockerMountTempRootFromEnv(
  options: Readonly<ResolveDockerMountTempRootOptions> = {},
): string {
  const platform = options.platform ?? process.platform;
  const lexical = getDockerMountTempRootFromEnv({ ...options, platform });
  if (platform === "darwin") {
    _assertNonSymlinkDarwinMountRootSync(lexical);
  }
  const canonical = _canonicalizeExistingOrAncestorSync(lexical);
  if (!isSafeAbsoluteHostPath(canonical)) {
    throw new Error("Invalid docker mount temp root from environment.");
  }
  return canonical;
}

/**
 * Creates a canonical, non-symlink temporary directory (`0o755`) under a
 * Docker-mountable parent directory (`0o700` when created under `~/.cache`
 * on macOS) so container UID 10001 can read mounted trees under Colima.
 *
 * @param prefix Leaf directory prefix passed to `mkdtemp`.
 * @param options Optional explicit `baseDir` and private-base creation flags.
 * @returns Canonical path to the newly created temporary directory.
 */
export async function createDockerMountTempDir(
  prefix: string,
  options: Readonly<{ baseDir?: string; ensurePrivateBase?: boolean }> = {},
): Promise<string> {
  const baseDir = options.baseDir ?? getDockerMountTempRootFromEnv();
  const usePrivateBase =
    options.ensurePrivateBase ??
    (options.baseDir !== undefined || process.platform === "darwin");
  if (usePrivateBase) {
    await mkdir(dirname(baseDir), { recursive: true });
    await ensurePrivateNonSymlinkDir(baseDir);
  }
  const canonicalBase = await assertCanonicalHostDir(
    baseDir,
    "docker mount temp base",
  );
  const created = await realpath(await mkdtemp(join(canonicalBase, prefix)));
  await chmod(created, 0o755);
  return created;
}
