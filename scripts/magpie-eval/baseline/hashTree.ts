import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  assertCanonicalDirectory,
  readRegularNoFollow,
  toPosixRelative,
} from "../shared/fsNoFollow.ts";
import { compareCodeUnits } from "../shared/primitives.ts";
import { mapInBatches, sha256Hex } from "./canonicalJson.ts";

const FILE_HASH_BATCH_SIZE = 64;

/** Digest summary for an installed package directory tree. */
export type InstalledDirDigest = {
  files: Record<string, string>;
  treeSha256: string;
  fileCount: number;
  totalBytes: number;
};

type CollectRegularFilesOptions = {
  rootDir: string;
  currentDir: string;
  skipTopLevel?: ReadonlySet<string>;
  shouldSkip?: (relPosix: string, isDir: boolean) => boolean;
};

type CollectDirEntryOptions = CollectRegularFilesOptions & {
  entryName: string;
  isSymlink: boolean;
  isDir: boolean;
  isFile: boolean;
};

/** Handles one directory entry while collecting regular files recursively. */
async function _collectDirEntry(
  options: Readonly<CollectDirEntryOptions>,
): Promise<string[]> {
  const { rootDir, currentDir, entryName, skipTopLevel, shouldSkip } = options;
  const fullPath = join(currentDir, entryName);
  const relPosix = toPosixRelative(rootDir, fullPath);
  if (currentDir === rootDir && skipTopLevel?.has(entryName)) {
    return [];
  }
  if (options.isSymlink) {
    throw new Error(`Baseline refuses symlinked entry: ${relPosix}`);
  }
  if (shouldSkip?.(relPosix, options.isDir) === true) {
    return [];
  }
  if (options.isDir) {
    return _collectRegularFiles({
      rootDir,
      currentDir: fullPath,
      skipTopLevel,
      shouldSkip,
    });
  }
  if (options.isFile) {
    return [relPosix];
  }
  throw new Error(`Baseline refuses non-regular entry: ${relPosix}`);
}

/** Recursively collects regular file paths under `currentDir`, no symlinks. */
async function _collectRegularFiles(
  options: Readonly<CollectRegularFilesOptions>,
): Promise<string[]> {
  const entries = await readdir(options.currentDir, { withFileTypes: true });
  const sorted = [...entries].sort((left, right) => {
    return compareCodeUnits(left.name, right.name);
  });
  const nested = await Promise.all(
    sorted.map((entry) => {
      return _collectDirEntry({
        ...options,
        entryName: entry.name,
        isSymlink: entry.isSymbolicLink(),
        isDir: entry.isDirectory(),
        isFile: entry.isFile(),
      });
    }),
  );
  return nested.flat();
}

/** Hashes a list of relative regular files under `baseDir` safely. */
async function _hashRelativeFiles(
  baseDir: string,
  relPaths: readonly string[],
  labelPrefix: string,
): Promise<{ files: Record<string, string>; totalBytes: number }> {
  const sorted = [...relPaths].sort(compareCodeUnits);
  const hashed = await mapInBatches(
    sorted,
    FILE_HASH_BATCH_SIZE,
    async (relPosix) => {
      const fullPath = join(baseDir, ...relPosix.split("/"));
      const bytes = await readRegularNoFollow(
        fullPath,
        `${labelPrefix} ${relPosix}`,
      );
      return {
        relPosix,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
      };
    },
  );
  const totalBytes = hashed.reduce((sum, item) => {
    return sum + item.byteLength;
  }, 0);
  const files = Object.fromEntries(
    hashed.map((item) => {
      return [item.relPosix, item.sha256] as const;
    }),
  );
  return { files, totalBytes };
}

/**
 * Computes a sorted digest map for an installed package directory (skipping
 * nested `node_modules`), caching in-flight promises by directory path.
 *
 * @param pkgDir Canonical installed package directory.
 * @param cache Shared per-run digest promise cache.
 * @returns File map, combined tree SHA-256, file count, and total bytes.
 */
export async function hashInstalledPackageDir(
  pkgDir: string,
  cache: Map<string, Promise<InstalledDirDigest>>,
): Promise<InstalledDirDigest> {
  const cached = cache.get(pkgDir);
  if (cached !== undefined) {
    return cached;
  }
  const pending = (async (): Promise<InstalledDirDigest> => {
    const relPaths = await _collectRegularFiles({
      rootDir: pkgDir,
      currentDir: pkgDir,
      skipTopLevel: new Set(["node_modules"]),
    });
    const { files, totalBytes } = await _hashRelativeFiles(
      pkgDir,
      relPaths,
      "Installed package entry",
    );
    const orderedPairs = Object.entries(files).sort(([left], [right]) => {
      return compareCodeUnits(left, right);
    });
    return {
      files,
      treeSha256: sha256Hex(JSON.stringify(orderedPairs)),
      fileCount: orderedPairs.length,
      totalBytes,
    };
  })();
  cache.set(pkgDir, pending);
  return pending;
}

/**
 * Collects and hashes shared `packages/core` runtime files (excluding tests
 * and Markdown docs).
 *
 * @param realRoot Canonical workspace root directory.
 * @returns Map of workspace-relative POSIX paths to SHA-256 hex digests.
 */
export async function hashSharedCoreClosure(
  realRoot: string,
): Promise<Record<string, string>> {
  const coreRoot = join(realRoot, "packages", "core");
  await assertCanonicalDirectory(coreRoot, "packages/core");
  const relFiles = await _collectRegularFiles({
    rootDir: coreRoot,
    currentDir: coreRoot,
    skipTopLevel: new Set([
      "node_modules",
      "tsconfig.json",
      "vitest.config.ts",
    ]),
    shouldSkip: (relPosix, isDir) => {
      return (
        !isDir && (relPosix.endsWith(".test.ts") || relPosix.endsWith(".md"))
      );
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `packages/core/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(realRoot, prefixed, "Core file");
  return files;
}

/**
 * Collects and hashes arm A (`bare-pi`) owned runtime wrapper files.
 *
 * @param realRoot Canonical workspace root directory.
 * @returns Map of workspace-relative POSIX paths to SHA-256 hex digests.
 */
export async function hashBareOwnedInputs(
  realRoot: string,
): Promise<Record<string, string>> {
  const bareRoot = join(realRoot, "scripts", "magpie-eval", "barePi");
  await assertCanonicalDirectory(bareRoot, "scripts/magpie-eval/barePi");
  const relFiles = await _collectRegularFiles({
    rootDir: bareRoot,
    currentDir: bareRoot,
    shouldSkip: (relPosix, isDir) => {
      return (
        !isDir && (relPosix.endsWith(".test.ts") || relPosix.endsWith(".md"))
      );
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `scripts/magpie-eval/barePi/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(
    realRoot,
    prefixed,
    "bare-pi file",
  );
  return files;
}

/**
 * Collects and hashes arm B (`magpie-legacy`) owned runtime files (excluding
 * manifest, tests, and non-`SYSTEM.md` Markdown files).
 *
 * @param realRoot Canonical workspace root directory.
 * @returns Map of workspace-relative POSIX paths to SHA-256 hex digests.
 */
export async function hashLegacyOwnedInputs(
  realRoot: string,
): Promise<Record<string, string>> {
  const legacyRoot = join(realRoot, "birds", "magpie-legacy");
  await assertCanonicalDirectory(legacyRoot, "birds/magpie-legacy");
  const relFiles = await _collectRegularFiles({
    rootDir: legacyRoot,
    currentDir: legacyRoot,
    skipTopLevel: new Set([
      "node_modules",
      "baseline.v1.json",
      "tsconfig.json",
      "vitest.config.ts",
    ]),
    shouldSkip: (relPosix, isDir) => {
      return (
        !isDir &&
        (relPosix.endsWith(".test.ts") ||
          (relPosix.endsWith(".md") && relPosix !== "SYSTEM.md"))
      );
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `birds/magpie-legacy/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(
    realRoot,
    prefixed,
    "magpie-legacy file",
  );
  return files;
}
