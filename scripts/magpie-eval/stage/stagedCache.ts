import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
  formatSafeZodError,
} from "../evidence/evidence.ts";
import {
  getErrorCode,
  makeSiblingRuntimeDirFromOut,
} from "../shared/fsNoFollow.ts";
import {
  assertExpectedArchivesPresent,
  extractVerifiedRuntimeWorkspace,
  extractVerifiedUvToolCaches,
} from "./cacheExtract.ts";
import { indexExtractedTrees } from "./cacheTreeDigest.ts";
import {
  type CacheEntryMap,
  CONTAINER_READABLE_SUBDIRS,
  type ExtractedTreeMap,
  isRegularFileNoFollow,
  type PreparePrivateSiblingStagedCacheOptions,
  readRegularWithModeNoFollow,
  STAGED_CACHE_MANIFEST_SCHEMA,
  STAGED_CACHE_SUBDIRS,
  writeAtomicFile,
} from "./stagedCacheTypes.ts";

export {
  cloneVerifiedUvCacheToScratch,
  verifyPrivateSiblingStagedCache,
} from "./cacheVerify.ts";
export type {
  CloneVerifiedUvCacheOptions,
  ExtractedTreeDigest,
  PreparePrivateSiblingStagedCacheOptions,
  StagedCacheManifest,
  VerifyPrivateSiblingStagedCacheOptions,
} from "./stagedCacheTypes.ts";

type CopyOneStagedFileOptions = {
  sourcePath: string;
  destinationDir: string;
  entryName: string;
  logicalId: string;
  containerReadable: boolean;
  entries: CacheEntryMap;
};

type CopyStagedDirEntryOptions = {
  sourceDir: string;
  destinationDir: string;
  logicalPrefix: string;
  entryName: string;
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
};

type CopySubtreeOptions = {
  sourceDir: string;
  destinationDir: string;
  logicalPrefix: string;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
};

type PopulateTempStagedCacheOptions = {
  canonicalInputs: string;
  tempStagedDir: string;
  entries: CacheEntryMap;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

type WriteValidatedCacheManifestOptions = {
  tempStagedDir: string;
  runId: string;
  entries: CacheEntryMap;
  extractedTrees: ExtractedTreeMap;
  canonicalInputs: string;
  canonicalOut: string;
};

/** Copies one regular file into `destinationDir` and records its hash entry. */
async function _copyOneStagedFile(
  options: Readonly<CopyOneStagedFileOptions>,
): Promise<void> {
  const { bytes, mode } = await readRegularWithModeNoFollow(
    options.sourcePath,
    options.logicalId,
  );
  const isExecutable = (mode & 0o111) !== 0;
  const safeMode = options.containerReadable
    ? isExecutable
      ? 0o755
      : 0o644
    : isExecutable
      ? 0o700
      : 0o600;
  await writeAtomicFile({
    dir: options.destinationDir,
    name: options.entryName,
    bytes,
    mode: safeMode,
  });
  options.entries[options.logicalId] = {
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
    mode: safeMode,
  };
}

/** Copies one directory entry inside `_copySubtreeNoFollow`. */
async function _copyStagedDirEntry(
  options: Readonly<CopyStagedDirEntryOptions>,
): Promise<void> {
  if (options.skipTopLevelNames?.has(options.entryName) === true) {
    return;
  }
  const sourcePath = join(options.sourceDir, options.entryName);
  const destinationPath = join(options.destinationDir, options.entryName);
  const logicalId = `${options.logicalPrefix}/${options.entryName}`;
  if (options.isSymlink) {
    throw new Error(`Refusing symlink in staged input: ${logicalId}.`);
  }
  if (options.isDirectory) {
    await _copySubtreeNoFollow({
      sourceDir: sourcePath,
      destinationDir: destinationPath,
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
    sourcePath,
    destinationDir: options.destinationDir,
    entryName: options.entryName,
    logicalId,
    containerReadable: options.containerReadable,
    entries: options.entries,
  });
}

/** Recursively copies regular files under `sourceDir` into `destinationDir`. */
async function _copySubtreeNoFollow(
  options: Readonly<CopySubtreeOptions>,
): Promise<void> {
  const sourceStats = await lstat(options.sourceDir).catch((error: unknown) => {
    return getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (sourceStats === undefined) {
    return;
  }
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    throw new Error(
      `Staged input ${options.logicalPrefix} must be a regular directory.`,
    );
  }
  const dirMode = options.containerReadable ? 0o755 : 0o700;
  await mkdir(options.destinationDir, { recursive: true, mode: dirMode });
  await chmod(options.destinationDir, dirMode);
  const dirEntries = await readdir(options.sourceDir, { withFileTypes: true });
  const sorted = [...dirEntries].sort((left, right) => {
    return left.name.localeCompare(right.name);
  });
  for (const entry of sorted) {
    await _copyStagedDirEntry({
      sourceDir: options.sourceDir,
      destinationDir: options.destinationDir,
      logicalPrefix: options.logicalPrefix,
      entryName: entry.name,
      isSymlink: entry.isSymbolicLink(),
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
      containerReadable: options.containerReadable,
      skipTopLevelNames: options.skipTopLevelNames,
      entries: options.entries,
    });
  }
}

/** Populates staged subdirs in `tempStagedDir`, extracts/indexes trees. */
async function _populateTempStagedCache(
  options: Readonly<PopulateTempStagedCacheOptions>,
): Promise<ExtractedTreeMap> {
  const hasWorkspaceArchive = await isRegularFileNoFollow(
    join(options.canonicalInputs, "runtime", "workspace.tar.gz"),
  );
  for (const subdir of STAGED_CACHE_SUBDIRS) {
    const skipTopLevelNames =
      subdir === "runtime" && hasWorkspaceArchive
        ? new Set(["workspace"])
        : undefined;
    await _copySubtreeNoFollow({
      sourceDir: join(options.canonicalInputs, subdir),
      destinationDir: join(options.tempStagedDir, subdir),
      logicalPrefix: subdir,
      containerReadable: CONTAINER_READABLE_SUBDIRS.has(subdir),
      skipTopLevelNames,
      entries: options.entries,
    });
  }
  assertExpectedArchivesPresent(options.entries, options.expectedArchiveSha256);
  await extractVerifiedRuntimeWorkspace(
    options.tempStagedDir,
    options.entries,
    options.expectedArchiveSha256,
  );
  await extractVerifiedUvToolCaches(
    options.tempStagedDir,
    options.entries,
    options.expectedArchiveSha256,
  );
  return indexExtractedTrees(options.tempStagedDir);
}

/** Atomically replaces `<runtimeDir>/staged` with validated `tempStagedDir`. */
async function _swapStagedDirAtomic(
  runtimeDir: string,
  tempStagedDir: string,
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
      return getErrorCode(error) === "ENOENT" ? false : Promise.reject(error);
    });
  if (hadExisting) {
    await rename(stagedDir, backupDir);
  }
  try {
    await rename(tempStagedDir, stagedDir);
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

/** Validates and writes `cache-manifest.json` (`0o600`) with leak check. */
async function _writeValidatedCacheManifest(
  options: Readonly<WriteValidatedCacheManifestOptions>,
): Promise<void> {
  const payload =
    Object.keys(options.extractedTrees).length > 0
      ? {
          schemaVersion: 1 as const,
          runId: options.runId,
          entries: options.entries,
          extractedTrees: options.extractedTrees,
        }
      : {
          schemaVersion: 1 as const,
          runId: options.runId,
          entries: options.entries,
        };
  const checked = STAGED_CACHE_MANIFEST_SCHEMA.safeParse(payload);
  if (!checked.success) {
    throw new Error(formatSafeZodError("cache-manifest.json", checked.error));
  }
  const manifest = checked.data;
  const serialized = `${JSON.stringify(manifest, undefined, 2)}\n`;
  assertNoLeakedBytes(manifest, serialized, {
    label: "staged-cache-manifest",
    forbiddenPaths: [options.canonicalInputs, options.canonicalOut],
  });
  await writeAtomicFile({
    dir: options.tempStagedDir,
    name: "cache-manifest.json",
    bytes: Buffer.from(serialized, "utf8"),
    mode: 0o600,
  });
}

/**
 * Prepares the private sibling staged cache indexed strictly by
 * campaign-relative logical IDs, verifying archive SHA-256 digests and tar
 * member safety before extracting `runtime/workspace.tar.gz` and
 * `uv-tools/*.tar` with `--no-same-owner`, masking container-readable
 * permissions (`0o755`/`0o644`), and persisting zero host `$INPUTS` mappings.
 *
 * @param options Canonical inputs/out dirs, `runId`, and archive digests.
 */
export async function preparePrivateSiblingStagedCache(
  options: Readonly<PreparePrivateSiblingStagedCacheOptions>,
): Promise<void> {
  const runtimeDir = makeSiblingRuntimeDirFromOut(options.canonicalOut);
  const checkedRuntime = await assertSafeEvidencePath(
    runtimeDir,
    "sibling runtime cache",
  );
  if (!checkedRuntime.exists) {
    await mkdir(checkedRuntime.canonical, { recursive: true, mode: 0o700 });
  }
  await chmod(checkedRuntime.canonical, 0o700);
  const tempStagedDir = join(
    checkedRuntime.canonical,
    `.staged-tmp-${randomBytes(8).toString("hex")}`,
  );
  await mkdir(tempStagedDir, { recursive: true, mode: 0o755 });
  await chmod(tempStagedDir, 0o755);
  try {
    const entries: CacheEntryMap = {};
    const extractedTrees = await _populateTempStagedCache({
      canonicalInputs: options.canonicalInputs,
      tempStagedDir,
      entries,
      expectedArchiveSha256: options.expectedArchiveSha256,
    });
    await _writeValidatedCacheManifest({
      tempStagedDir,
      runId: options.runId,
      entries,
      extractedTrees,
      canonicalInputs: options.canonicalInputs,
      canonicalOut: options.canonicalOut,
    });
    await _swapStagedDirAtomic(checkedRuntime.canonical, tempStagedDir);
  } catch (error: unknown) {
    await rm(tempStagedDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
