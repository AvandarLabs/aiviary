import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import { pathExistsNoFollow } from "../shared/fsNoFollow.ts";
import { assertSafeSymlinkTarget } from "./cacheArchive.ts";
import {
  compareCodeUnits,
  DIR_BATCH_CONCURRENCY,
  EXTRACTED_TREE_SPECS,
  type ExtractedTreeDigest,
  type ExtractedTreeId,
  type ExtractedTreeMap,
  FILE_BATCH_CONCURRENCY,
  readRegularWithModeNoFollow,
  runInBatches,
} from "./stagedCacheTypes.ts";

type TreeRecordTuple =
  | readonly ["root", "", number]
  | readonly ["dir", string, number]
  | readonly ["file", string, number, number, string]
  | readonly ["symlink", string, string];

type CollectTreeRecordsOptions = {
  dirPath: string;
  relativePosix: string;
  treeId: ExtractedTreeId;
  allowHostUvPythonSymlinks: boolean;
  records: TreeRecordTuple[];
  counts: { files: number; dirs: number; symlinks: number; bytes: number };
};

/** Inspects one non-directory extracted entry (regular file or symlink). */
async function _recordExtractedLeafEntry(
  fullPath: string,
  relativePosix: string,
  options: Readonly<CollectTreeRecordsOptions>,
): Promise<void> {
  const stats = await lstat(fullPath);
  if (stats.isSymbolicLink()) {
    const linkTarget = await readlink(fullPath);
    assertSafeSymlinkTarget({
      memberNormalized: relativePosix,
      linkTarget,
      label: options.treeId,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
    options.counts.symlinks += 1;
    options.records.push(["symlink", relativePosix, sha256Hex(linkTarget)]);
    return;
  }
  if (!stats.isFile()) {
    throw new Error(
      `Refusing non-regular entry in extracted tree ${options.treeId}: ${relativePosix}.`,
    );
  }
  const { bytes, mode } = await readRegularWithModeNoFollow(
    fullPath,
    `${options.treeId}/${relativePosix}`,
  );
  options.counts.files += 1;
  options.counts.bytes += bytes.byteLength;
  options.records.push([
    "file",
    relativePosix,
    mode,
    bytes.byteLength,
    sha256Hex(bytes),
  ]);
}

/** Recursively collects deterministic file, dir, and symlink records. */
async function _collectExtractedTreeRecords(
  options: Readonly<CollectTreeRecordsOptions>,
): Promise<void> {
  const children = await readdir(options.dirPath, { withFileTypes: true });
  const sorted = [...children].sort((left, right) => {
    return compareCodeUnits(left.name, right.name);
  });
  const childDirs = sorted.filter((entry) => {
    return entry.isDirectory();
  });
  const childLeaves = sorted.filter((entry) => {
    return !entry.isDirectory();
  });
  const buildRelative = (name: string): string => {
    return options.relativePosix === ""
      ? name
      : `${options.relativePosix}/${name}`;
  };
  await runInBatches(childLeaves, FILE_BATCH_CONCURRENCY, (entry) => {
    return _recordExtractedLeafEntry(
      join(options.dirPath, entry.name),
      buildRelative(entry.name),
      options,
    );
  });
  await runInBatches(childDirs, DIR_BATCH_CONCURRENCY, async (entry) => {
    const fullPath = join(options.dirPath, entry.name);
    const relativePosix = buildRelative(entry.name);
    const stats = await lstat(fullPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(
        `Unexpected non-directory in extracted tree ${options.treeId}: ${relativePosix}.`,
      );
    }
    options.counts.dirs += 1;
    options.records.push(["dir", relativePosix, stats.mode & 0o777]);
    await _collectExtractedTreeRecords({
      ...options,
      dirPath: fullPath,
      relativePosix,
    });
  });
}

/** Computes a complete cryptographic digest of an immutable extracted tree. */
export async function hashExtractedTreeDigest(options: {
  rootDir: string;
  treeId: ExtractedTreeId;
  allowHostUvPythonSymlinks: boolean;
}): Promise<ExtractedTreeDigest> {
  const rootStats = await lstat(options.rootDir);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error(
      `Extracted tree ${options.treeId} must be a regular non-symlink directory.`,
    );
  }
  const records: TreeRecordTuple[] = [["root", "", rootStats.mode & 0o777]];
  const counts = { files: 0, dirs: 0, symlinks: 0, bytes: 0 };
  await _collectExtractedTreeRecords({
    dirPath: options.rootDir,
    relativePosix: "",
    treeId: options.treeId,
    allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    records,
    counts,
  });
  records.sort((left, right) => {
    return (
      compareCodeUnits(left[1], right[1]) || compareCodeUnits(left[0], right[0])
    );
  });
  return {
    treeSha256: sha256Hex(JSON.stringify(records)),
    entryCount: counts.files + counts.dirs + counts.symlinks,
    fileCount: counts.files,
    dirCount: counts.dirs,
    symlinkCount: counts.symlinks,
    totalFileBytes: counts.bytes,
  };
}

/** Indexes every extracted immutable tree present inside `stagedDir`. */
export async function indexExtractedTrees(
  stagedDir: string,
): Promise<ExtractedTreeMap> {
  const result: ExtractedTreeMap = {};
  for (const spec of EXTRACTED_TREE_SPECS) {
    const rootDir = join(stagedDir, ...spec.treeId.split("/"));
    if (!(await pathExistsNoFollow(rootDir))) {
      continue;
    }
    result[spec.treeId] = await hashExtractedTreeDigest({
      rootDir,
      treeId: spec.treeId,
      allowHostUvPythonSymlinks: spec.allowHostUvPythonSymlinks,
    });
  }
  return result;
}
