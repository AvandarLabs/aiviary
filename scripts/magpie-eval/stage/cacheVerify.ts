import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
  parseJsonStrictSafe,
} from "../evidence/evidence.ts";
import {
  getErrorCode,
  pathExistsNoFollow,
  readRegularNoFollow,
} from "../shared/fsNoFollow.ts";
import { hashExtractedTreeDigest } from "./cacheTreeDigest.ts";
import {
  ALLOWED_STAGED_SUBDIR_SET,
  type CacheEntryMap,
  type CloneVerifiedUvCacheOptions,
  EXTRACTED_TREE_ID_SET,
  EXTRACTED_TREE_SPECS,
  FILE_BATCH_CONCURRENCY,
  readRegularWithModeNoFollow,
  runInBatches,
  STAGED_CACHE_MANIFEST_SCHEMA,
  type StagedCacheManifest,
  type VerifyPrivateSiblingStagedCacheOptions,
} from "./stagedCacheTypes.ts";

/** Validates that a manifest entry key stays inside an allowed subdir. */
function _parseSafeManifestLogicalId(logicalId: string): string[] {
  if (
    logicalId === "" ||
    logicalId.startsWith("/") ||
    logicalId.includes("\\") ||
    logicalId.includes("\0")
  ) {
    throw new Error("Invalid staged cache manifest entry path.");
  }
  const segments = logicalId.split("/");
  if (
    segments.length < 2 ||
    segments.some((segment) => {
      return segment === "" || segment === "." || segment === "..";
    })
  ) {
    throw new Error("Invalid staged cache manifest entry segments.");
  }
  if (!ALLOWED_STAGED_SUBDIR_SET.has(segments[0]!)) {
    throw new Error("Disallowed staged cache manifest subdirectory.");
  }
  return segments;
}

/** Verifies every entry recorded in `manifest` matches its file on disk. */
async function _verifyStagedCacheEntries(
  canonicalStaged: string,
  entries: Readonly<CacheEntryMap>,
): Promise<void> {
  const entryList = Object.entries(entries);
  await runInBatches(entryList, FILE_BATCH_CONCURRENCY, async ([id, meta]) => {
    const segments = _parseSafeManifestLogicalId(id);
    const { bytes, mode } = await readRegularWithModeNoFollow(
      join(canonicalStaged, ...segments),
      `staged cache entry ${id}`,
    );
    if (bytes.byteLength !== meta.bytes || sha256Hex(bytes) !== meta.sha256) {
      throw new Error(`Staged cache entry hash mismatch: ${id}.`);
    }
    if (meta.mode !== undefined && mode !== meta.mode) {
      throw new Error(`Staged cache entry mode mismatch: ${id}.`);
    }
  });
}

/** Walks non-extracted subtrees and rejects any extra unindexed files. */
async function _verifyNoExtraNonExtractedEntries(
  dirPath: string,
  relativePrefix: string,
  entries: Readonly<CacheEntryMap>,
): Promise<void> {
  const children = await readdir(dirPath, { withFileTypes: true });
  for (const entry of children) {
    const relativePosix = `${relativePrefix}/${entry.name}`;
    if (EXTRACTED_TREE_ID_SET.has(relativePosix)) {
      continue;
    }
    const fullPath = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in staged cache: ${relativePosix}.`);
    }
    if (entry.isDirectory()) {
      await _verifyNoExtraNonExtractedEntries(fullPath, relativePosix, entries);
      continue;
    }
    if (!entry.isFile() || entries[relativePosix] === undefined) {
      throw new Error(
        `Unexpected extra entry in staged cache: ${relativePosix}.`,
      );
    }
  }
}

/** Verifies top-level staged dir contains only allowed subdirs/manifest. */
async function _verifyStagedTopLevel(
  canonicalStaged: string,
  entries: Readonly<CacheEntryMap>,
): Promise<void> {
  const topEntries = await readdir(canonicalStaged, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.name === "cache-manifest.json") {
      continue;
    }
    if (!ALLOWED_STAGED_SUBDIR_SET.has(entry.name)) {
      throw new Error(
        `Unexpected top-level staged cache entry: ${entry.name}.`,
      );
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Staged cache subdir must be directory: ${entry.name}.`);
    }
    await _verifyNoExtraNonExtractedEntries(
      join(canonicalStaged, entry.name),
      entry.name,
      entries,
    );
  }
}

/** Asserts every extracted immutable tree matches its manifest digest. */
async function _verifyExtractedTrees(
  canonicalStaged: string,
  manifest: Readonly<StagedCacheManifest>,
): Promise<void> {
  for (const spec of EXTRACTED_TREE_SPECS) {
    const rootDir = join(canonicalStaged, ...spec.treeId.split("/"));
    const existsOnDisk = await pathExistsNoFollow(rootDir);
    const archivePresent = manifest.entries[spec.archiveId] !== undefined;
    const expected = manifest.extractedTrees?.[spec.treeId];
    if (!existsOnDisk && !archivePresent && expected === undefined) {
      continue;
    }
    if (expected === undefined) {
      throw new Error(
        `Missing extractedTrees manifest digest for ${spec.treeId}.`,
      );
    }
    if (!existsOnDisk) {
      throw new Error(`Missing extracted tree directory: ${spec.treeId}.`);
    }
    const actual = await hashExtractedTreeDigest({
      rootDir,
      treeId: spec.treeId,
      allowHostUvPythonSymlinks: spec.allowHostUvPythonSymlinks,
    });
    const matches =
      actual.treeSha256 === expected.treeSha256 &&
      actual.entryCount === expected.entryCount &&
      actual.fileCount === expected.fileCount &&
      actual.dirCount === expected.dirCount &&
      actual.symlinkCount === expected.symlinkCount &&
      actual.totalFileBytes === expected.totalFileBytes;
    if (!matches) {
      throw new Error(
        `Extracted staged cache tree verification mismatch: ${spec.treeId}.`,
      );
    }
  }
}

/**
 * Clones a verified immutable `uv-tools` cache (`smevals-cache` or
 * `harbor-cache`) into a per-slot disposable scratch directory so `uvx` can
 * create ephemeral environments and lock files without mutating the immutable
 * sibling staged cache.
 *
 * @param options Staged cache dir, target uv cache name, and slot scratch dir.
 * @returns Path to the writable scratch copy (or staged path in mocks).
 */
export async function cloneVerifiedUvCacheToScratch(
  options: Readonly<CloneVerifiedUvCacheOptions>,
): Promise<string> {
  const sourceDir = join(options.stagedCacheDir, "uv-tools", options.cacheName);
  let stats;
  try {
    stats = await lstat(sourceDir);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return sourceDir;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `Staged uv cache ${options.cacheName} must be a regular directory.`,
    );
  }
  const destinationParent = join(options.scratchDir, "uv-tools");
  const destinationDir = join(destinationParent, options.cacheName);
  await mkdir(destinationParent, { recursive: true, mode: 0o700 });
  await chmod(destinationParent, 0o700);
  await rm(destinationDir, { recursive: true, force: true });
  try {
    await cp(sourceDir, destinationDir, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
  } catch {
    await cp(sourceDir, destinationDir, {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  return destinationDir;
}

/**
 * Verifies `<stagedCacheDir>/cache-manifest.json` (`schemaVersion`, `runId`,
 * leak scan, copied regular files, absence of extra files, and full extracted
 * immutable tree digests for `runtime/workspace/` and `uv-tools/` caches)
 * before `smoke` or `run` dispatches any slot.
 *
 * @param options Staged cache dir, expected `runId`, and optional `out`.
 * @returns Validated `StagedCacheManifest`.
 */
export async function verifyPrivateSiblingStagedCache(
  options: Readonly<VerifyPrivateSiblingStagedCacheOptions>,
): Promise<StagedCacheManifest> {
  const checked = await assertSafeEvidencePath(
    options.stagedCacheDir,
    "staged cache directory",
  );
  if (!checked.exists) {
    throw new Error(
      "Missing private sibling staged cache; run `pnpm magpie-eval stage` first.",
    );
  }
  const manifestBytes = await readRegularNoFollow(
    join(checked.canonical, "cache-manifest.json"),
    "cache-manifest.json",
  );
  const manifest = parseJsonStrictSafe(
    manifestBytes.toString("utf8"),
    STAGED_CACHE_MANIFEST_SCHEMA,
    "cache-manifest.json",
  );
  if (options.canonicalOut !== undefined) {
    assertNoLeakedBytes(manifest, manifestBytes, {
      label: "staged-cache-manifest",
      forbiddenPaths: [options.canonicalOut],
    });
  }
  if (manifest.runId !== options.expectedRunId) {
    throw new Error(
      "Staged cache cache-manifest.json runId does not match campaign.json.",
    );
  }
  await _verifyStagedCacheEntries(checked.canonical, manifest.entries);
  await _verifyStagedTopLevel(checked.canonical, manifest.entries);
  await _verifyExtractedTrees(checked.canonical, manifest);
  return manifest;
}
