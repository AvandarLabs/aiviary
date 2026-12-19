import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sha256Hex } from "../baseline/baseline.ts";
import { resolveSiblingRuntimeDir } from "../campaign/recovery.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
} from "../evidence/evidence.ts";
import { RUN_ID_SCHEMA } from "../evidence/schemas.ts";

const execFileAsync = promisify(execFile);

const CONTAINER_READABLE_SUBDIRS = new Set(["tasks", "verifier", "runtime"]);
const STAGED_CACHE_SUBDIRS = [
  "tasks",
  "verifier",
  "runtime",
  "uv-tools",
] as const;

const UV_TOOL_EXTRACTIONS: ReadonlyArray<readonly [string, string]> = [
  ["smevals-0.2.0.tar", "smevals-cache"],
  ["harbor-0.30.0.tar", "harbor-cache"],
];

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const STAGED_CACHE_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  entries: z.record(
    z.string().min(1),
    z.strictObject({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().min(0),
    }),
  ),
});

type CacheEntryMap = Record<string, { sha256: string; bytes: number }>;

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Reads a verified non-symlink regular file safely without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<{ bytes: Buffer; mode: number }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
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
    return { bytes: await handle.readFile(), mode: fdStats.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** Writes `bytes` atomically via exclusive temp + sync + rename + chmod. */
async function _writeAtomicFile(
  dir: string,
  name: string,
  bytes: Uint8Array,
  mode: number,
): Promise<void> {
  const target = join(dir, name);
  const tmp = join(dir, `.tmp-${name}-${randomBytes(8).toString("hex")}`);
  const handle = await open(tmp, EXCLUSIVE_WRITE_FLAGS, mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tmp, target);
  await chmod(target, mode);
}

/** Checks whether `filePath` exists as a regular non-symlink file. */
async function _isRegularFileNoFollow(filePath: string): Promise<boolean> {
  try {
    const stats = await lstat(filePath);
    return !stats.isSymbolicLink() && stats.isFile();
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Copies one regular file into `dstDir` and records its logical hash entry. */
async function _copyOneStagedFile(options: {
  srcPath: string;
  dstDir: string;
  entryName: string;
  logicalId: string;
  containerReadable: boolean;
  entries: CacheEntryMap;
}): Promise<void> {
  const { bytes, mode } = await _readRegularNoFollow(
    options.srcPath,
    options.logicalId,
  );
  const isExec = (mode & 0o111) !== 0;
  const safeMode = options.containerReadable
    ? isExec
      ? 0o755
      : 0o644
    : isExec
      ? 0o700
      : 0o600;
  await _writeAtomicFile(options.dstDir, options.entryName, bytes, safeMode);
  options.entries[options.logicalId] = {
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

/** Copies one directory entry inside `_copySubtreeNoFollow`, rejecting symlinks. */
async function _copyStagedDirEntry(options: {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  entryName: string;
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
}): Promise<void> {
  if (options.skipTopLevelNames?.has(options.entryName) === true) {
    return;
  }
  const srcPath = join(options.srcDir, options.entryName);
  const dstPath = join(options.dstDir, options.entryName);
  const logicalId = `${options.logicalPrefix}/${options.entryName}`;
  if (options.isSymlink) {
    throw new Error(`Refusing symlink in staged input: ${logicalId}.`);
  }
  if (options.isDirectory) {
    await _copySubtreeNoFollow({
      srcDir: srcPath,
      dstDir: dstPath,
      logicalPrefix: logicalId,
      containerReadable: options.containerReadable,
      entries: options.entries,
    });
    return;
  }
  if (!options.isFile) {
    throw new Error(`Refusing non-regular staged input: ${logicalId}.`);
  }
  await _copyOneStagedFile({
    srcPath,
    dstDir: options.dstDir,
    entryName: options.entryName,
    logicalId,
    containerReadable: options.containerReadable,
    entries: options.entries,
  });
}

/** Recursively copies regular files under `srcDir` into `dstDir`, returning logical entries. */
async function _copySubtreeNoFollow(options: {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
}): Promise<void> {
  const srcStats = await lstat(options.srcDir).catch((error: unknown) => {
    return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (srcStats === undefined) {
    return;
  }
  if (srcStats.isSymbolicLink() || !srcStats.isDirectory()) {
    throw new Error(
      `Staged input ${options.logicalPrefix} must be a regular directory.`,
    );
  }
  const dirMode = options.containerReadable ? 0o755 : 0o700;
  await mkdir(options.dstDir, { recursive: true, mode: dirMode });
  await chmod(options.dstDir, dirMode);
  const dirEntries = await readdir(options.srcDir, { withFileTypes: true });
  const sorted = [...dirEntries].sort((left, right) => {
    return left.name.localeCompare(right.name);
  });
  await sorted.reduce(async (previous, entry) => {
    await previous;
    await _copyStagedDirEntry({
      srcDir: options.srcDir,
      dstDir: options.dstDir,
      logicalPrefix: options.logicalPrefix,
      entryName: entry.name,
      isSymlink: entry.isSymbolicLink(),
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
      containerReadable: options.containerReadable,
      skipTopLevelNames: options.skipTopLevelNames,
      entries: options.entries,
    });
  }, Promise.resolve());
}

/** Enforces `a+rX` permissions recursively without following symlinks. */
async function _ensureTreeContainerReadable(dirPath: string): Promise<void> {
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink()) {
    return;
  }
  if (stats.isDirectory()) {
    await chmod(dirPath, (stats.mode & 0o777) | 0o755);
    const children = await readdir(dirPath, { withFileTypes: true });
    await children.reduce(async (previous, child) => {
      await previous;
      await _ensureTreeContainerReadable(join(dirPath, child.name));
    }, Promise.resolve());
    return;
  }
  if (stats.isFile()) {
    const mode = stats.mode & 0o777;
    const readableMode = (mode & 0o111) !== 0 ? mode | 0o555 : mode | 0o444;
    await chmod(dirPath, readableMode);
  }
}

/** Extracts verified `runtime/workspace.tar.gz` into `runtime/workspace` (`0o755`/`a+rX`). */
async function _extractVerifiedRuntimeWorkspace(
  stagedDir: string,
): Promise<void> {
  const archivePath = join(stagedDir, "runtime", "workspace.tar.gz");
  if (!(await _isRegularFileNoFollow(archivePath))) {
    return;
  }
  const destDir = join(stagedDir, "runtime", "workspace");
  await rm(destDir, { recursive: true, force: true });
  await mkdir(destDir, { recursive: true, mode: 0o755 });
  await execFileAsync("tar", ["-xzf", archivePath, "-C", destDir]);
  await _ensureTreeContainerReadable(destDir);
  await chmod(destDir, 0o755);
}

/** Extracts verified `uv-tools/*.tar` archives into `smevals-cache` / `harbor-cache`. */
async function _extractVerifiedUvToolCaches(stagedDir: string): Promise<void> {
  await UV_TOOL_EXTRACTIONS.reduce(async (previous, [tarName, cacheName]) => {
    await previous;
    const archivePath = join(stagedDir, "uv-tools", tarName);
    if (!(await _isRegularFileNoFollow(archivePath))) {
      return;
    }
    const cacheDir = join(stagedDir, "uv-tools", cacheName);
    await rm(cacheDir, { recursive: true, force: true });
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await chmod(cacheDir, 0o700);
    await execFileAsync("tar", ["-xf", archivePath, "-C", cacheDir]);
  }, Promise.resolve());
}

/** Populates all staged subdirectories into `tmpStaged` and extracts verified archives. */
async function _populateTempStagedCache(options: {
  canonicalInputs: string;
  tmpStaged: string;
  entries: CacheEntryMap;
}): Promise<void> {
  const hasWorkspaceArchive = await _isRegularFileNoFollow(
    join(options.canonicalInputs, "runtime", "workspace.tar.gz"),
  );
  await STAGED_CACHE_SUBDIRS.reduce(async (previous, subdir) => {
    await previous;
    const skipTopLevelNames =
      subdir === "runtime" && hasWorkspaceArchive
        ? new Set(["workspace"])
        : undefined;
    await _copySubtreeNoFollow({
      srcDir: join(options.canonicalInputs, subdir),
      dstDir: join(options.tmpStaged, subdir),
      logicalPrefix: subdir,
      containerReadable: CONTAINER_READABLE_SUBDIRS.has(subdir),
      skipTopLevelNames,
      entries: options.entries,
    });
  }, Promise.resolve());
  await _extractVerifiedRuntimeWorkspace(options.tmpStaged);
  await _extractVerifiedUvToolCaches(options.tmpStaged);
}

/** Atomically replaces `<runtimeDir>/staged` with validated `tmpStaged`. */
async function _swapStagedDirAtomic(
  runtimeDir: string,
  tmpStaged: string,
): Promise<void> {
  const stagedDir = join(runtimeDir, "staged");
  const backupDir = join(
    runtimeDir,
    `.staged-prev-${randomBytes(6).toString("hex")}`,
  );
  const hadExisting = await lstat(stagedDir)
    .then(() => {
      return true;
    })
    .catch((error: unknown) => {
      return _errorCode(error) === "ENOENT" ? false : Promise.reject(error);
    });
  if (hadExisting) {
    await rename(stagedDir, backupDir);
  }
  try {
    await rename(tmpStaged, stagedDir);
  } catch (error: unknown) {
    if (hadExisting) {
      await rename(backupDir, stagedDir).catch(() => {});
    }
    throw error;
  }
  if (hadExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Validates and atomically writes `cache-manifest.json` (`0o600`) with leak check. */
async function _writeValidatedCacheManifest(options: {
  tmpStaged: string;
  runId: string;
  entries: CacheEntryMap;
  canonicalInputs: string;
  canonicalOut: string;
}): Promise<void> {
  const manifest = STAGED_CACHE_MANIFEST_SCHEMA.parse({
    schemaVersion: 1,
    runId: options.runId,
    entries: options.entries,
  });
  const serialized = `${JSON.stringify(manifest, undefined, 2)}\n`;
  assertNoLeakedBytes(manifest, serialized, {
    label: "staged-cache-manifest",
    forbiddenPaths: [options.canonicalInputs, options.canonicalOut],
  });
  await _writeAtomicFile(
    options.tmpStaged,
    "cache-manifest.json",
    Buffer.from(serialized, "utf8"),
    0o600,
  );
}

/**
 * Prepares the private sibling staged cache indexed strictly by
 * campaign-relative logical IDs, extracting verified `runtime/workspace.tar.gz`
 * and `uv-tools/*.tar` caches with container-readable permissions on runtime
 * mounts (`0o755`/`a+rX`) while keeping the sibling root and manifest private
 * (`0o700`/`0o600`) and persisting zero host `$INPUTS` path mappings.
 *
 * @param options Canonical inputs dir, canonical out dir, and campaign `runId`.
 */
export async function preparePrivateSiblingStagedCache(options: {
  canonicalInputs: string;
  canonicalOut: string;
  runId: string;
}): Promise<void> {
  const runtimeDir = resolveSiblingRuntimeDir(options.canonicalOut);
  const checkedRuntime = await assertSafeEvidencePath(
    runtimeDir,
    "sibling runtime cache",
  );
  if (!checkedRuntime.exists) {
    await mkdir(checkedRuntime.canonical, { recursive: true, mode: 0o700 });
  }
  await chmod(checkedRuntime.canonical, 0o700);
  const tmpStaged = join(
    checkedRuntime.canonical,
    `.staged-tmp-${randomBytes(8).toString("hex")}`,
  );
  await mkdir(tmpStaged, { recursive: true, mode: 0o755 });
  await chmod(tmpStaged, 0o755);
  try {
    const entries: CacheEntryMap = {};
    await _populateTempStagedCache({
      canonicalInputs: options.canonicalInputs,
      tmpStaged,
      entries,
    });
    await _writeValidatedCacheManifest({
      tmpStaged,
      runId: options.runId,
      entries,
      canonicalInputs: options.canonicalInputs,
      canonicalOut: options.canonicalOut,
    });
    await _swapStagedDirAtomic(checkedRuntime.canonical, tmpStaged);
  } catch (error: unknown) {
    await rm(tmpStaged, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
