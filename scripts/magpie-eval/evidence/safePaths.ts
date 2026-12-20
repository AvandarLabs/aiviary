import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  sep,
} from "node:path";
import { getErrorCode, pathsOverlap } from "../shared/fsNoFollow.ts";
import { LOGICAL_PATH_SCHEMA } from "./baseSchemas.ts";
import { parseStrictSafe } from "./leakScan.ts";

const DARWIN_SYSTEM_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

const DESTRUCTIVE_PATHS = new Set([
  "/",
  "/Users",
  "/home",
  "/tmp",
  "/private",
  "/private/tmp",
  "/private/var",
  "/var",
  "/var/folders",
  "/etc",
  "/private/etc",
  "/opt",
  "/opt/m2",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Applications",
  "/Library",
  "/root",
]);

/** Runtime-only host roots for `$INPUTS`, `$SCRATCH`, and `$CAMPAIGN`. */
export type LogicalPathRoots = {
  inputs: string;
  scratch: string;
  campaign: string;
};

/** Options for expanding a logical token path at replay time. */
export type ExpandLogicalPathOptions = {
  logicalPath: string;
  roots: Readonly<LogicalPathRoots>;
};

/** Validates basic absolute path syntax with no traversal or NUL bytes. */
function _assertCleanAbsolute(target: string, label: string): string {
  if (target === "" || target.includes("\0") || !isAbsolute(target)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (target.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  const normalized = normalize(target);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error(`${label} must not be the filesystem root.`);
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Allows macOS root-owned `/var`, `/tmp`, and `/etc` OS aliases only. */
async function _isAllowedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expected = DARWIN_SYSTEM_LINKS[prefix];
  if (expected === undefined) {
    return false;
  }
  const [stats, target] = await Promise.all([lstat(prefix), readlink(prefix)]);
  return stats.isSymbolicLink() && stats.uid === 0 && target === expected;
}

/** Walks path prefixes from root, refusing user symlinks and non-dirs. */
async function _walkPrefixes(
  prefixes: readonly string[],
  index: number,
  canonicalParent: string,
  label: string,
): Promise<{ canonical: string; exists: boolean }> {
  const prefix = prefixes[index];
  if (prefix === undefined) {
    return { canonical: canonicalParent, exists: true };
  }
  let stats;
  try {
    stats = await lstat(prefix);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      const rest = prefixes.slice(index).map((item) => {
        return basename(item);
      });
      return { canonical: join(canonicalParent, ...rest), exists: false };
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    const darwinTarget = DARWIN_SYSTEM_LINKS[prefix];
    if (
      darwinTarget !== undefined &&
      (await _isAllowedDarwinSystemLink(prefix))
    ) {
      return _walkPrefixes(prefixes, index + 1, join("/", darwinTarget), label);
    }
    throw new Error(`${label} must not traverse a symlink.`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} contains a non-directory segment.`);
  }
  return _walkPrefixes(
    prefixes,
    index + 1,
    join(canonicalParent, basename(prefix)),
    label,
  );
}

/** Builds root-to-leaf path prefixes for a normalized absolute path. */
function _buildPrefixes(trimmed: string): { root: string; prefixes: string[] } {
  const { root } = parse(trimmed);
  const parts = trimmed
    .slice(root.length)
    .split(sep)
    .filter((part) => {
      return part.length > 0;
    });
  const prefixes = parts.reduce<string[]>(
    (acc, part) => {
      return [...acc, join(acc[acc.length - 1] ?? root, part)];
    },
    [root],
  );
  return { root, prefixes };
}

/** Rejects destructive targets such as system roots, home, and tmpdir. */
async function _assertNotDestructive(
  canonical: string,
  label: string,
): Promise<void> {
  if (DESTRUCTIVE_PATHS.has(canonical)) {
    throw new Error(`${label} must not target a protected system directory.`);
  }
  const realHome = await realpath(homedir()).catch(() => {
    return homedir();
  });
  const realTmp = await realpath(tmpdir()).catch(() => {
    return tmpdir();
  });
  if (canonical === realHome || canonical === realTmp) {
    throw new Error(`${label} must not target home or temp root directly.`);
  }
}

/** Rejects any path residing inside (or equal to) a Git repository worktree. */
async function _assertOutsideGitRepo(
  canonical: string,
  label: string,
): Promise<void> {
  const check = async (cursor: string): Promise<void> => {
    try {
      await lstat(join(cursor, ".git"));
      throw new Error(`${label} must lie outside any Git repository.`);
    } catch (error: unknown) {
      const code = getErrorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
    const parent = dirname(cursor);
    if (parent !== cursor) {
      await check(parent);
    }
  };
  await check(canonical);
}

/**
 * Validates that `target` is a clean absolute non-symlink directory path
 * outside every Git repository and protected root.
 *
 * @param target Candidate destination or scratch path.
 * @param label Safe diagnostic label (never echoes user secrets).
 * @returns Canonical resolved path and whether it currently exists.
 */
export async function assertSafeEvidencePath(
  target: string,
  label: string,
): Promise<{ canonical: string; exists: boolean }> {
  const trimmed = _assertCleanAbsolute(target, label);
  const { root, prefixes } = _buildPrefixes(trimmed);
  const walked = await _walkPrefixes(prefixes, 1, root, label);
  if (walked.exists) {
    const actual = await realpath(trimmed);
    if (actual !== walked.canonical) {
      throw new Error(`${label} canonical path drifted.`);
    }
  }
  await _assertNotDestructive(walked.canonical, label);
  await _assertOutsideGitRepo(walked.canonical, label);
  return walked;
}

/**
 * Validates `out` and rejects overlap with an optional `inputs` directory.
 *
 * @param out Candidate evidence destination directory.
 * @param inputs Optional inputs directory to guard against overlap.
 * @returns Canonical paths and whether `out` already exists.
 */
export async function getValidatedOut(
  out: string,
  inputs?: string,
): Promise<{
  canonicalOut: string;
  exists: boolean;
  canonicalInputs?: string;
}> {
  const resolvedOut = await assertSafeEvidencePath(out, "evidence destination");
  if (inputs === undefined) {
    return { canonicalOut: resolvedOut.canonical, exists: resolvedOut.exists };
  }
  const trimmedInputs = _assertCleanAbsolute(inputs, "inputs directory");
  const { root, prefixes } = _buildPrefixes(trimmedInputs);
  const resolvedInputs = await _walkPrefixes(
    prefixes,
    1,
    root,
    "inputs directory",
  );
  if (pathsOverlap(resolvedOut.canonical, resolvedInputs.canonical)) {
    throw new Error("Evidence destination must not overlap inputs directory.");
  }
  return {
    canonicalOut: resolvedOut.canonical,
    exists: resolvedOut.exists,
    canonicalInputs: resolvedInputs.canonical,
  };
}

/** Rejects any existing symlink segment under `rootDir` along `restPosix`. */
async function _assertNoSymlinkInSuffix(
  rootDir: string,
  restPosix: string,
): Promise<void> {
  const segments = restPosix.split("/");
  for (const [index, segment] of segments.entries()) {
    const prefix = join(rootDir, ...segments.slice(0, index + 1));
    const stats = await lstat(prefix).catch((error: unknown) => {
      return getErrorCode(error) === "ENOENT"
        ? undefined
        : Promise.reject(error);
    });
    if (stats !== undefined && stats.isSymbolicLink()) {
      throw new Error(`Expanded logical path traverses symlink at ${segment}.`);
    }
  }
}

/**
 * Expands a logical replay path (`$INPUTS`, `$SCRATCH`, or `$CAMPAIGN`)
 * against validated runtime-only host roots without persisting any mapping.
 *
 * @param options Logical token path and operator-supplied host roots.
 * @returns Resolved canonical host path strictly inside the selected root.
 */
export async function expandLogicalPath(
  options: Readonly<ExpandLogicalPathOptions>,
): Promise<string> {
  const logical = parseStrictSafe(
    LOGICAL_PATH_SCHEMA,
    options.logicalPath,
    "logicalPath",
  );
  const slashIndex = logical.indexOf("/");
  const token = slashIndex === -1 ? logical : logical.slice(0, slashIndex);
  const rest = slashIndex === -1 ? "" : logical.slice(slashIndex + 1);
  const rawRoot =
    token === "$INPUTS"
      ? options.roots.inputs
      : token === "$SCRATCH"
        ? options.roots.scratch
        : options.roots.campaign;
  const trimmed = _assertCleanAbsolute(rawRoot, `root for ${token}`);
  const { root, prefixes } = _buildPrefixes(trimmed);
  const walked = await _walkPrefixes(prefixes, 1, root, `root for ${token}`);
  if (rest === "") {
    return walked.canonical;
  }
  const candidate = join(walked.canonical, ...rest.split("/"));
  const rel = relative(walked.canonical, candidate);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("Expanded logical path escapes target root.");
  }
  await _assertNoSymlinkInSuffix(walked.canonical, rest);
  return candidate;
}
