import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  sep,
} from "node:path";
import type { FileIdentity } from "../safety.types.ts";

const _MAX_CASE_PROBE_ENTRIES = 16;

const _DARWIN_SYSTEM_LINKS = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
} as const satisfies Record<string, string>;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Strictly decodes raw UTF-8 path bytes, throwing on invalid sequences.
 *
 * Used across safety, checkpoint, and shell guards when reading raw OS names,
 * for example Git NUL listings or `opendir` buffer entries.
 */
export function decodeStrictUtf8Bytes(rawBytes: Readonly<Uint8Array>): string {
  try {
    return _STRICT_UTF8_DECODER.decode(rawBytes);
  } catch (error: unknown) {
    throw new Error("Encountered invalid UTF-8 path encoding.", {
      cause: error,
    });
  }
}

/**
 * Extracts a string errno code from an unknown filesystem or process error.
 *
 * Used across guard helpers, for example to distinguish `ENOENT` or `EEXIST`
 * from unexpected I/O failures.
 */
export function getErrnoCodeFromError(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

/**
 * Returns ancestor prefixes from root down to `normalizedPath`, inclusive.
 *
 * Used by real-directory validation, case-sensitivity probing, and Git admin
 * root walks.
 */
export function makePrefixesFromNormalizedPath(
  normalizedPath: string,
): string[] {
  const { root } = parse(normalizedPath);
  const remainder = normalizedPath.slice(root.length);
  const parts = remainder.split(sep).filter((part) => {
    return part.length > 0;
  });
  return parts.reduce<string[]>(
    (prefixes, part) => {
      const previous = prefixes[prefixes.length - 1] ?? root;
      return [...prefixes, join(previous, part)];
    },
    [root],
  );
}

/** Returns the expected Darwin symlink target for a verified system prefix. */
function _getDarwinSystemLinkTarget(prefix: string): string | undefined {
  return Object.entries(_DARWIN_SYSTEM_LINKS).find(([key]) => {
    return key === prefix;
  })?.[1];
}

/** Checks whether `prefix` is a verified macOS root-owned system symlink. */
async function _isVerifiedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = _getDarwinSystemLinkTarget(prefix);
  if (expectedTarget === undefined) {
    return false;
  }
  try {
    const [stats, target] = await Promise.all([
      lstat(prefix),
      readlink(prefix),
    ]);
    return (
      stats.isSymbolicLink() && stats.uid === 0 && target === expectedTarget
    );
  } catch {
    return false;
  }
}

/**
 * Maps a verified macOS `/var`, `/tmp`, or `/etc` prefix to `/private/...`.
 *
 * Called by `pathsWalkHelpers` when checking lexical workspace containment.
 */
export async function normalizeDarwinAliasPrefix(
  cleanPath: string,
): Promise<string> {
  if (process.platform !== "darwin") {
    return cleanPath;
  }
  const match = Object.entries(_DARWIN_SYSTEM_LINKS).find(([prefix]) => {
    return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
  });
  if (match === undefined || !(await _isVerifiedDarwinSystemLink(match[0]))) {
    return cleanPath;
  }
  return join("/", match[1], cleanPath.slice(match[0].length));
}

/** Validates an absolute non-root path with no NUL bytes or `..` segments. */
function _assertCleanAbsolutePath(
  options: Readonly<{ inputPath: string; label: string }>,
): string {
  const { inputPath, label } = options;
  if (inputPath === "" || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new Error(`${label} must be a clean absolute path.`);
  }
  if (inputPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  const normalized = normalize(inputPath);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error(`${label} must not be the filesystem root.`);
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Validates one existing directory segment without crossing user symlinks. */
async function _validateDirectorySegment(
  options: Readonly<{
    prefix: string;
    parentCanonical: string;
    label: string;
  }>,
): Promise<string> {
  const { prefix, parentCanonical, label } = options;
  const stats = await lstat(prefix);
  if (stats.isSymbolicLink()) {
    const darwinTarget = _getDarwinSystemLinkTarget(prefix);
    if (
      darwinTarget !== undefined &&
      (await _isVerifiedDarwinSystemLink(prefix))
    ) {
      return join("/", darwinTarget);
    }
    throw new Error(`${label} must not traverse a symlink: ${prefix}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} contains a non-directory segment: ${prefix}`);
  }
  return join(parentCanonical, basename(prefix));
}

/**
 * Validates that every component of an existing directory path is free of
 * user symlinks and returns its canonical path.
 *
 * Used by `createWorkspace`, `storageHelpers`, and `retainSpill` when
 * validating launch roots, bird homes, and private guard storage directories.
 */
export async function getSafeRealDirectoryFromPath(
  options: Readonly<{ path: string; label: string }>,
): Promise<string> {
  const normalized = _assertCleanAbsolutePath({
    inputPath: options.path,
    label: options.label,
  });
  const { root } = parse(normalized);
  const prefixes = makePrefixesFromNormalizedPath(normalized);
  let expectedCanonical = root;
  for (const prefix of prefixes.slice(1)) {
    expectedCanonical = await _validateDirectorySegment({
      prefix,
      parentCanonical: expectedCanonical,
      label: options.label,
    });
  }
  const actualCanonical = await realpath(normalized);
  if (actualCanonical !== expectedCanonical) {
    throw new Error(`${options.label} canonical path drifted during check.`);
  }
  return actualCanonical;
}

/** Toggles ASCII letter case in a single path component for FS probing. */
function _toggleAsciiCase(name: string): string {
  return [...name]
    .map((character) => {
      if (character >= "a" && character <= "z") {
        return character.toUpperCase();
      }
      if (character >= "A" && character <= "Z") {
        return character.toLowerCase();
      }
      return character;
    })
    .join("");
}

/** Tests whether toggling ASCII case on `targetPath` hits the same inode. */
async function _sameInodeWithToggledCase(
  options: Readonly<{ targetPath: string; expectedIdentity: FileIdentity }>,
): Promise<boolean> {
  const name = basename(options.targetPath);
  const toggled = _toggleAsciiCase(name);
  if (toggled === name) {
    return false;
  }
  try {
    const toggledStats = await lstat(
      join(dirname(options.targetPath), toggled),
      { bigint: true },
    );
    return (
      toggledStats.dev === options.expectedIdentity.dev &&
      toggledStats.ino === options.expectedIdentity.ino
    );
  } catch {
    return false;
  }
}

/** Finds an existing same-mount entry inside `dirPath` with ASCII letters. */
async function _findAlphaChildInDir(
  options: Readonly<{ dirPath: string; targetDev: bigint }>,
): Promise<{ path: string; identity: FileIdentity } | undefined> {
  try {
    const dir = await opendir(options.dirPath);
    let checked = 0;
    try {
      while (checked < _MAX_CASE_PROBE_ENTRIES) {
        const entry = await dir.read();
        if (entry === null) {
          return undefined;
        }
        checked += 1;
        if (!/[A-Za-z]/.test(entry.name)) {
          continue;
        }
        const candidatePath = join(options.dirPath, entry.name);
        try {
          const childStats = await lstat(candidatePath, { bigint: true });
          if (childStats.dev === options.targetDev) {
            return {
              path: candidatePath,
              identity: { dev: childStats.dev, ino: childStats.ino },
            };
          }
        } catch {
          continue;
        }
      }
    } finally {
      await dir.close();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Determines whether the filesystem containing existing `dirPath` is
 * case-insensitive using read-only inode comparison without writing files.
 *
 * Used across workspace initialization, path walking, and read observations.
 */
export async function detectCaseInsensitive(dirPath: string): Promise<boolean> {
  const dirStats = await lstat(dirPath, { bigint: true });
  const targetDev = dirStats.dev;
  const prefixes = makePrefixesFromNormalizedPath(dirPath).slice(1).reverse();

  for (const candidate of prefixes) {
    if (!/[A-Za-z]/.test(basename(candidate))) {
      continue;
    }
    try {
      const stats = await lstat(candidate, { bigint: true });
      if (stats.dev !== targetDev) {
        continue;
      }
      return await _sameInodeWithToggledCase({
        targetPath: candidate,
        expectedIdentity: { dev: stats.dev, ino: stats.ino },
      });
    } catch {
      continue;
    }
  }
  const child = await _findAlphaChildInDir({ dirPath, targetDev });
  return child === undefined
    ? false
    : _sameInodeWithToggledCase({
        targetPath: child.path,
        expectedIdentity: child.identity,
      });
}
