import type { BigIntStats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, parse, sep } from "node:path";
import { resolveBirdHome } from "@avandar/aiviary-core";
import { MAGPIE_BRAND } from "../../brand.ts";
import {
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
  makePrefixesFromNormalizedPath,
} from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { inspectDirectoryGitAdminStatus } from "../../guards/safety/pathsGitHelpers/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import type {
  CreatePlanningScopeOptions,
  ExistingPrefixScan,
  InspectedHomePrefix,
} from "./workspace.types.ts";

/** Validates an absolute, non-root bird-home candidate with no `..` or NUL. */
function _assertCleanAbsoluteHome(inputPath: string): string {
  if (inputPath === "" || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new Error("Bird home must be a clean absolute path.");
  }
  if (inputPath.split(/[/\\]/).includes("..")) {
    throw new Error("Bird home must not contain parent traversal segments.");
  }
  const normalized = normalize(inputPath);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error("Bird home must not be the filesystem root.");
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/**
 * Computes the requested bird home path via core `resolveBirdHome` using only
 * explicitly provided options and environment values.
 */
export function getRequestedBirdHome(
  options: Readonly<CreatePlanningScopeOptions>,
): string {
  if (options.home !== undefined) {
    const cleanExplicit = _assertCleanAbsoluteHome(options.home);
    const resolved = resolveBirdHome({
      name: MAGPIE_BRAND.name,
      env: { MAGPIE_HOME: cleanExplicit },
    });
    return _assertCleanAbsoluteHome(resolved);
  }
  const env = options.env ?? {};
  const rawOverride = env["MAGPIE_HOME"];
  if (
    rawOverride !== undefined &&
    (rawOverride.includes("\0") || rawOverride.split(/[/\\]/).includes(".."))
  ) {
    throw new Error("MAGPIE_HOME must not contain NUL or parent traversal.");
  }
  const resolved = resolveBirdHome({
    name: MAGPIE_BRAND.name,
    env,
    userHome: options.userHome,
  });
  return _assertCleanAbsoluteHome(resolved);
}

/** Rejects world-writable directories lacking the sticky bit. */
function _assertNotWorldWritableDir(
  options: Readonly<{ stats: BigIntStats; label: string }>,
): void {
  const modeBits = Number(options.stats.mode & 0o7777n);
  if ((modeBits & 0o002) !== 0 && (modeBits & 0o1000) === 0) {
    throw new Error(
      `Unsafe ${options.label}: world-writable directory without sticky bit.`,
    );
  }
}

/** Probes one home path prefix without following links or creating dirs. */
async function _probeHomePrefixSegment(
  prefix: string,
): Promise<{ status: "missing" } | { status: "present"; stats: BigIntStats }> {
  let stats: BigIntStats;
  try {
    stats = await lstat(prefix, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return { status: "missing" };
    }
    throw new Error("Failed to inspect birdHome ancestor directory.", {
      cause: error,
    });
  }
  if (!stats.isSymbolicLink()) {
    if (!stats.isDirectory()) {
      throw new Error(`birdHome contains a non-directory segment: ${prefix}`);
    }
    _assertNotWorldWritableDir({ stats, label: "birdHome ancestor" });
  }
  return { status: "present", stats };
}

/** Walks existing prefixes of `normalizedHome` without creating directories. */
async function _findExistingHomePrefix(
  normalizedHome: string,
): Promise<ExistingPrefixScan> {
  const prefixes = makePrefixesFromNormalizedPath(normalizedHome);
  const rootPath = prefixes[0] ?? parse(normalizedHome).root;
  let deepestExistingPath = rootPath;
  let deepestExistingStats = await lstat(rootPath, { bigint: true });
  let lastExistingIndex = 0;

  for (let index = 1; index < prefixes.length; index += 1) {
    const prefix = prefixes[index];
    if (prefix === undefined) {
      break;
    }
    const probe = await _probeHomePrefixSegment(prefix);
    if (probe.status === "missing") {
      return {
        deepestExistingPath,
        deepestExistingStats,
        lastExistingIndex,
        missingSegments: prefixes.slice(index).map((item) => {
          return basename(item);
        }),
      };
    }
    deepestExistingPath = prefix;
    deepestExistingStats = probe.stats;
    lastExistingIndex = index;
  }
  return {
    deepestExistingPath,
    deepestExistingStats,
    lastExistingIndex,
    missingSegments: [],
  };
}

/** Collects `(dev, ino)` identities for every existing prefix of `dirPath`. */
export async function collectPrefixIdentities(
  dirPath: string,
): Promise<FileIdentity[]> {
  const prefixes = makePrefixesFromNormalizedPath(dirPath);
  const statsList = await Promise.all(
    prefixes.map((prefix) => {
      return lstat(prefix, { bigint: true });
    }),
  );
  return statsList.map((entry) => {
    return { dev: entry.dev, ino: entry.ino };
  });
}

/** Gets expected dir identity, dereferencing verified Darwin links only. */
async function _getExpectedPrefixIdentity(
  options: Readonly<{
    found: ExistingPrefixScan;
    canonicalExistingPrefix: string;
  }>,
): Promise<FileIdentity> {
  const { found, canonicalExistingPrefix } = options;
  const recordedIdentity: FileIdentity = {
    dev: found.deepestExistingStats.dev,
    ino: found.deepestExistingStats.ino,
  };
  if (
    !found.deepestExistingStats.isSymbolicLink() ||
    canonicalExistingPrefix === found.deepestExistingPath
  ) {
    return recordedIdentity;
  }
  const linkStats = await lstat(found.deepestExistingPath, { bigint: true });
  if (
    !linkStats.isSymbolicLink() ||
    !areIdentitiesEqual({
      left: { dev: linkStats.dev, ino: linkStats.ino },
      right: recordedIdentity,
    })
  ) {
    throw new Error("birdHome existing prefix changed during validation.");
  }
  const targetStats = await stat(found.deepestExistingPath, { bigint: true });
  return { dev: targetStats.dev, ino: targetStats.ino };
}

/** Re-verifies canonical existing prefix stats and ownership when present. */
async function _verifyCanonicalExistingPrefix(
  options: Readonly<{ found: ExistingPrefixScan }>,
): Promise<{
  canonicalExistingPrefix: string;
  existingHomeIdentity: FileIdentity | undefined;
}> {
  const { found } = options;
  const canonicalExistingPrefix =
    found.lastExistingIndex === 0
      ? found.deepestExistingPath
      : await getSafeRealDirectoryFromPath({
          path: found.deepestExistingPath,
          label: "birdHome",
        });
  const [liveStats, expectedIdentity] = await Promise.all([
    lstat(canonicalExistingPrefix, { bigint: true }),
    _getExpectedPrefixIdentity({ found, canonicalExistingPrefix }),
  ]);
  const liveIdentity: FileIdentity = { dev: liveStats.dev, ino: liveStats.ino };
  if (
    liveStats.isSymbolicLink() ||
    !liveStats.isDirectory() ||
    !areIdentitiesEqual({ left: liveIdentity, right: expectedIdentity })
  ) {
    throw new Error("birdHome existing prefix changed during validation.");
  }
  _assertNotWorldWritableDir({ stats: liveStats, label: "birdHome" });
  if (found.missingSegments.length > 0) {
    return { canonicalExistingPrefix, existingHomeIdentity: undefined };
  }
  if (
    typeof process.getuid === "function" &&
    liveStats.uid !== BigInt(process.getuid())
  ) {
    throw new Error("Unsafe birdHome: unexpected directory owner.");
  }
  return { canonicalExistingPrefix, existingHomeIdentity: liveIdentity };
}

/** Validates existing home prefixes, missing suffix, and Git admin bounds. */
export async function inspectRequestedHome(
  options: Readonly<{
    normalizedHome: string;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<InspectedHomePrefix> {
  const found = await _findExistingHomePrefix(options.normalizedHome);
  const verified = await _verifyCanonicalExistingPrefix({ found });
  const hasDotGitSuffix = found.missingSegments.some((segment) => {
    return segment.toLowerCase() === ".git";
  });
  if (hasDotGitSuffix) {
    throw new Error("birdHome must not reside inside a .git directory.");
  }
  const adminStatus = await inspectDirectoryGitAdminStatus(
    verified.canonicalExistingPrefix,
    options.gitEnv,
  );
  if (adminStatus.status !== "outside") {
    throw new Error("birdHome must not reside in a Git admin directory.");
  }
  const existingPrefixIdentities = await collectPrefixIdentities(
    verified.canonicalExistingPrefix,
  );
  return {
    canonicalExistingPrefix: verified.canonicalExistingPrefix,
    missingSegments: found.missingSegments,
    candidateCanonicalHome: join(
      verified.canonicalExistingPrefix,
      ...found.missingSegments,
    ),
    existingHomeIdentity: verified.existingHomeIdentity,
    existingPrefixIdentities,
  };
}
