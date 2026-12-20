import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getErrorCode } from "../shared/fsNoFollow.ts";
import { RUN_ID_SCHEMA } from "../evidence/schemas.ts";

/** Subdirectories under the staged cache that must be container-readable. */
export const CONTAINER_READABLE_SUBDIRS = new Set([
  "tasks",
  "verifier",
  "runtime",
]);

/** Allowed top-level subdirectories inside the private sibling staged cache. */
export const STAGED_CACHE_SUBDIRS = [
  "tasks",
  "verifier",
  "runtime",
  "uv-tools",
] as const;

/** Set of allowed top-level staged cache subdirectory names. */
export const ALLOWED_STAGED_SUBDIR_SET = new Set<string>(STAGED_CACHE_SUBDIRS);

/** Regex matching a lowercase 64-character hex SHA-256 digest. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Maximum concurrent file operations per batch. */
export const FILE_BATCH_CONCURRENCY = 16;

/** Maximum concurrent directory operations per batch. */
export const DIR_BATCH_CONCURRENCY = 4;

/** Tar archive pairs extracted into `uv-tools/` cache directories. */
export const UV_TOOL_EXTRACTIONS: ReadonlyArray<readonly [string, string]> = [
  ["smevals-0.2.0.tar", "smevals-cache"],
  ["harbor-0.30.0.tar", "harbor-cache"],
];

/** Logical IDs of immutable extracted trees indexed in the cache manifest. */
export const EXTRACTED_TREE_IDS = [
  "runtime/workspace",
  "uv-tools/smevals-cache",
  "uv-tools/harbor-cache",
] as const;

/** Union of logical IDs for extracted immutable trees. */
export type ExtractedTreeId = (typeof EXTRACTED_TREE_IDS)[number];

/** Set of extracted tree logical IDs for quick membership checks. */
export const EXTRACTED_TREE_ID_SET = new Set<string>(EXTRACTED_TREE_IDS);

/** Specifications for each immutable extracted staged cache tree. */
export const EXTRACTED_TREE_SPECS = [
  {
    treeId: "runtime/workspace",
    archiveId: "runtime/workspace.tar.gz",
    allowHostUvPythonSymlinks: false,
  },
  {
    treeId: "uv-tools/smevals-cache",
    archiveId: "uv-tools/smevals-0.2.0.tar",
    allowHostUvPythonSymlinks: true,
  },
  {
    treeId: "uv-tools/harbor-cache",
    archiveId: "uv-tools/harbor-0.30.0.tar",
    allowHostUvPythonSymlinks: true,
  },
] as const;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const EXTRACTED_TREE_DIGEST_SCHEMA = z.strictObject({
  treeSha256: z.string().regex(SHA256_RE),
  entryCount: z.number().int().min(0),
  fileCount: z.number().int().min(0),
  dirCount: z.number().int().min(0),
  symlinkCount: z.number().int().min(0),
  totalFileBytes: z.number().int().min(0),
});

/** Zod schema for `<runtimeDir>/staged/cache-manifest.json`. */
export const STAGED_CACHE_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  entries: z.record(
    z.string().min(1),
    z.strictObject({
      sha256: z.string().regex(SHA256_RE),
      bytes: z.number().int().min(0),
      mode: z.number().int().min(0).max(0o777).optional(),
    }),
  ),
  extractedTrees: z
    .partialRecord(z.enum(EXTRACTED_TREE_IDS), EXTRACTED_TREE_DIGEST_SCHEMA)
    .optional(),
});

/** Validated digest summary for one immutable extracted staged cache tree. */
export type ExtractedTreeDigest = z.infer<typeof EXTRACTED_TREE_DIGEST_SCHEMA>;

/** Validated schema of `<runtimeDir>/staged/cache-manifest.json`. */
export type StagedCacheManifest = z.infer<typeof STAGED_CACHE_MANIFEST_SCHEMA>;

/** Options accepted by `preparePrivateSiblingStagedCache`. */
export type PreparePrivateSiblingStagedCacheOptions = {
  canonicalInputs: string;
  canonicalOut: string;
  runId: string;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

/** Options accepted by `verifyPrivateSiblingStagedCache`. */
export type VerifyPrivateSiblingStagedCacheOptions = {
  stagedCacheDir: string;
  expectedRunId: string;
  canonicalOut?: string;
};

/** Options accepted by `cloneVerifiedUvCacheToScratch`. */
export type CloneVerifiedUvCacheOptions = {
  stagedCacheDir: string;
  cacheName: "smevals-cache" | "harbor-cache";
  scratchDir: string;
};

/** Map of logical staged cache entry IDs to digest and mode metadata. */
export type CacheEntryMap = Record<
  string,
  { sha256: string; bytes: number; mode?: number }
>;

/** Map of extracted tree logical IDs to their computed digest summaries. */
export type ExtractedTreeMap = Partial<
  Record<ExtractedTreeId, ExtractedTreeDigest>
>;

/** Options accepted by `writeAtomicFile`. */
export type WriteAtomicFileOptions = {
  dir: string;
  name: string;
  bytes: Uint8Array;
  mode: number;
};

/** Runs `worker` over `items` in bounded-concurrency batches. */
export async function runInBatches<T>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const chunkCount = Math.ceil(items.length / batchSize);
  const chunkIndices = Array.from({ length: chunkCount }, (_unused, index) => {
    return index;
  });
  for (const chunkIndex of chunkIndices) {
    const start = chunkIndex * batchSize;
    await Promise.all(items.slice(start, start + batchSize).map(worker));
  }
}

/** Reads a non-symlink regular file safely and returns its bytes and mode. */
export async function readRegularWithModeNoFollow(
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
export async function writeAtomicFile(
  options: Readonly<WriteAtomicFileOptions>,
): Promise<void> {
  const targetPath = join(options.dir, options.name);
  const tempPath = join(
    options.dir,
    `.tmp-${options.name}-${randomBytes(8).toString("hex")}`,
  );
  const handle = await open(tempPath, EXCLUSIVE_WRITE_FLAGS, options.mode);
  try {
    await handle.writeFile(options.bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tempPath, targetPath);
  await chmod(targetPath, options.mode);
}

/** Checks whether `filePath` exists as a regular non-symlink file. */
export async function isRegularFileNoFollow(
  filePath: string,
): Promise<boolean> {
  try {
    const stats = await lstat(filePath);
    return !stats.isSymbolicLink() && stats.isFile();
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Compares two strings by UTF-16 code units for deterministic sorting. */
export function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}
