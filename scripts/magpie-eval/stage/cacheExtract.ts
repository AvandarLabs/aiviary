import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readdir, readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { sha256Hex } from "../baseline/baseline.ts";
import { readRegularNoFollow } from "../shared/fsNoFollow.ts";
import {
  assertSafeSymlinkTarget,
  inspectTarArchiveSafety,
} from "./cacheArchive.ts";
import {
  type CacheEntryMap,
  DIR_BATCH_CONCURRENCY,
  FILE_BATCH_CONCURRENCY,
  isRegularFileNoFollow,
  runInBatches,
  SHA256_RE,
  UV_TOOL_EXTRACTIONS,
} from "./stagedCacheTypes.ts";

const execFileAsync = promisify(execFile);

type VerifiedArchiveExtractOptions = {
  archivePath: string;
  destDir: string;
  logicalId: string;
  gzip: boolean;
  entries: Readonly<CacheEntryMap>;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

type HardenExtractedTreeOptions = {
  dirPath: string;
  relativePosix: string;
  maskContainerReadable: boolean;
  allowHostUvPythonSymlinks: boolean;
  label: string;
};

/** Verifies copied archive bytes against expected `stage.v1.json` SHA-256. */
async function _verifyCopiedArchiveSha256(
  options: Readonly<VerifiedArchiveExtractOptions>,
): Promise<void> {
  const expectedDigest = options.expectedArchiveSha256?.[options.logicalId];
  if (expectedDigest === undefined || !SHA256_RE.test(expectedDigest)) {
    throw new Error(
      `Missing expected SHA-256 digest for staged archive ${options.logicalId}.`,
    );
  }
  const bytes = await readRegularNoFollow(
    options.archivePath,
    options.logicalId,
  );
  const actualDigest = sha256Hex(bytes);
  const recordedDigest = options.entries[options.logicalId]?.sha256;
  if (actualDigest !== expectedDigest || recordedDigest !== expectedDigest) {
    throw new Error(
      `Staged archive SHA-256 mismatch for ${options.logicalId}.`,
    );
  }
}

/** Recursively hardens child entries of an extracted directory in batches. */
async function _hardenDirectoryChildren(
  options: Readonly<HardenExtractedTreeOptions>,
): Promise<void> {
  const children = await readdir(options.dirPath, { withFileTypes: true });
  const childDirs = children.filter((child) => {
    return child.isDirectory();
  });
  const childNonDirs = children.filter((child) => {
    return !child.isDirectory();
  });
  const nextRelative = (name: string): string => {
    return options.relativePosix === ""
      ? name
      : `${options.relativePosix}/${name}`;
  };
  await runInBatches(childNonDirs, FILE_BATCH_CONCURRENCY, (child) => {
    return _hardenExtractedTree({
      ...options,
      dirPath: join(options.dirPath, child.name),
      relativePosix: nextRelative(child.name),
    });
  });
  await runInBatches(childDirs, DIR_BATCH_CONCURRENCY, (child) => {
    return _hardenExtractedTree({
      ...options,
      dirPath: join(options.dirPath, child.name),
      relativePosix: nextRelative(child.name),
    });
  });
}

/** Checks symlink safety and optionally masks permissions with concurrency. */
async function _hardenExtractedTree(
  options: Readonly<HardenExtractedTreeOptions>,
): Promise<void> {
  const stats = await lstat(options.dirPath);
  if (stats.isSymbolicLink()) {
    const linkTarget = await readlink(options.dirPath);
    assertSafeSymlinkTarget({
      memberNormalized: options.relativePosix,
      linkTarget,
      label: options.label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
    return;
  }
  if (stats.isFile()) {
    if (options.maskContainerReadable) {
      const mode = stats.mode & 0o777;
      await chmod(options.dirPath, (mode & 0o111) !== 0 ? 0o755 : 0o644);
    }
    return;
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `Refusing non-regular extracted entry in ${options.label}.`,
    );
  }
  if (options.maskContainerReadable) {
    await chmod(options.dirPath, 0o755);
  }
  await _hardenDirectoryChildren(options);
}

/** Verifies archive digest and tar entries, then extracts safely. */
async function _extractVerifiedArchive(
  options: Readonly<VerifiedArchiveExtractOptions>,
  policy: Readonly<{
    destMode: number;
    maskContainerReadable: boolean;
    allowHostUvPythonSymlinks: boolean;
  }>,
): Promise<void> {
  await _verifyCopiedArchiveSha256(options);
  await inspectTarArchiveSafety({
    archivePath: options.archivePath,
    gzip: options.gzip,
    label: options.logicalId,
    allowHostUvPythonSymlinks: policy.allowHostUvPythonSymlinks,
  });
  await rm(options.destDir, { recursive: true, force: true });
  await mkdir(options.destDir, { recursive: true, mode: policy.destMode });
  await chmod(options.destDir, policy.destMode);
  const extractFlag = options.gzip ? "-xzf" : "-xf";
  await execFileAsync("tar", [
    "--no-same-owner",
    extractFlag,
    options.archivePath,
    "-C",
    options.destDir,
  ]);
  await _hardenExtractedTree({
    dirPath: options.destDir,
    relativePosix: "",
    maskContainerReadable: policy.maskContainerReadable,
    allowHostUvPythonSymlinks: policy.allowHostUvPythonSymlinks,
    label: options.logicalId,
  });
  await chmod(options.destDir, policy.destMode);
}

/** Extracts verified `runtime/workspace.tar.gz` with masked `0o755`/`0o644`. */
export async function extractVerifiedRuntimeWorkspace(
  stagedDir: string,
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): Promise<void> {
  const archivePath = join(stagedDir, "runtime", "workspace.tar.gz");
  if (!(await isRegularFileNoFollow(archivePath))) {
    return;
  }
  await _extractVerifiedArchive(
    {
      archivePath,
      destDir: join(stagedDir, "runtime", "workspace"),
      logicalId: "runtime/workspace.tar.gz",
      gzip: true,
      entries,
      expectedArchiveSha256,
    },
    {
      destMode: 0o755,
      maskContainerReadable: true,
      allowHostUvPythonSymlinks: false,
    },
  );
}

/** Extracts verified `uv-tools/*.tar` archives into private cache dirs. */
export async function extractVerifiedUvToolCaches(
  stagedDir: string,
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [tarName, cacheName] of UV_TOOL_EXTRACTIONS) {
    const archivePath = join(stagedDir, "uv-tools", tarName);
    if (!(await isRegularFileNoFollow(archivePath))) {
      continue;
    }
    await _extractVerifiedArchive(
      {
        archivePath,
        destDir: join(stagedDir, "uv-tools", cacheName),
        logicalId: `uv-tools/${tarName}`,
        gzip: false,
        entries,
        expectedArchiveSha256,
      },
      {
        destMode: 0o700,
        maskContainerReadable: false,
        allowHostUvPythonSymlinks: true,
      },
    );
  }
}

/** Asserts every expected archive digest corresponds to a copied archive. */
export function assertExpectedArchivesPresent(
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): void {
  if (expectedArchiveSha256 === undefined) {
    return;
  }
  Object.keys(expectedArchiveSha256).forEach((logicalId) => {
    if (entries[logicalId] === undefined) {
      throw new Error(`Expected staged archive missing: ${logicalId}.`);
    }
  });
}
