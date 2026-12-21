import { access, constants } from "node:fs/promises";
import { join, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FileIdentity } from "../safety.types.ts";

const _UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const _NARROW_NO_BREAK_SPACE = "\u202F";

const _PROTECTED_EXACT_NAMES = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".env",
]);

/**
 * Checks whether a single path component is a protected name or `.env.*`.
 *
 * Used by path walkers, descendant scans, and workspace checkpoint filters.
 */
export function isProtectedComponent(
  options: Readonly<{ component: string; isCaseInsensitive: boolean }>,
): boolean {
  const { component, isCaseInsensitive } = options;
  if (component === "" || component === "." || component === "..") {
    return false;
  }
  const normalized = isCaseInsensitive ? component.toLowerCase() : component;
  return (
    _PROTECTED_EXACT_NAMES.has(normalized) || normalized.startsWith(".env.")
  );
}

/** Normalizes a path string for boundary comparisons given case sensitivity. */
function _makeComparisonKeyFromPath(
  options: Readonly<{ targetPath: string; isCaseInsensitive: boolean }>,
): string {
  const { targetPath, isCaseInsensitive } = options;
  const { root } = parse(targetPath);
  const trimmed =
    targetPath === root || !targetPath.endsWith(sep)
      ? targetPath
      : targetPath.slice(0, -sep.length);
  return isCaseInsensitive ? trimmed.toLowerCase() : trimmed;
}

/**
 * Checks component-boundary equality between two absolute paths.
 *
 * Used by `workspacePathHelpers` and `gitActionClassifyHelpers`.
 */
export function arePathsEqual(
  options: Readonly<{
    left: string;
    right: string;
    isCaseInsensitive: boolean;
  }>,
): boolean {
  return (
    _makeComparisonKeyFromPath({
      targetPath: options.left,
      isCaseInsensitive: options.isCaseInsensitive,
    }) ===
    _makeComparisonKeyFromPath({
      targetPath: options.right,
      isCaseInsensitive: options.isCaseInsensitive,
    })
  );
}

/**
 * Checks whether `child` equals `parent` or resides strictly inside it.
 *
 * Used across safety path checks, shell authorization, and workspace
 * containment verification.
 */
export function isPathWithin(
  options: Readonly<{
    parent: string;
    child: string;
    isCaseInsensitive: boolean;
  }>,
): boolean {
  const parentKey = _makeComparisonKeyFromPath({
    targetPath: options.parent,
    isCaseInsensitive: options.isCaseInsensitive,
  });
  const childKey = _makeComparisonKeyFromPath({
    targetPath: options.child,
    isCaseInsensitive: options.isCaseInsensitive,
  });
  if (childKey === parentKey) {
    return true;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return childKey.startsWith(prefix);
}

/**
 * Checks whether `left` and `right` represent the exact same POSIX inode.
 *
 * Used by `workspacePathHelpers` for protected-root and drift checks.
 */
export function areIdentitiesEqual(
  options: Readonly<{
    left: FileIdentity | undefined;
    right: FileIdentity | undefined;
  }>,
): boolean {
  const { left, right } = options;
  if (left === undefined || right === undefined) {
    return false;
  }
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Splits a path into non-empty path segments, preserving `..`.
 *
 * Called by `pathsWalkHelpers` and `findProtectedSegment`.
 */
export function splitPathSegments(pathText: string): string[] {
  return pathText.split(/[/\\]+/).filter((segment) => {
    return segment.length > 0;
  });
}

/**
 * Finds the first protected component in a path string if any exists.
 *
 * Used by `symlinkWalkHelpers`, `componentWalkHelpers`, and `pathsWalkHelpers`.
 */
export function findProtectedSegment(
  options: Readonly<{ pathText: string; isCaseInsensitive: boolean }>,
): string | undefined {
  return splitPathSegments(options.pathText).find((segment) => {
    return isProtectedComponent({
      component: segment,
      isCaseInsensitive: options.isCaseInsensitive,
    });
  });
}

/** Expands leading `~`, `~/`, or `file://` forms for pi file tool paths. */
function _expandPiPathPrefix(
  options: Readonly<{ stripped: string; homeDir: string }>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const { stripped, homeDir } = options;
  if (stripped === "~") {
    return { ok: true, value: homeDir };
  }
  if (stripped.startsWith("~/")) {
    return { ok: true, value: join(homeDir, stripped.slice(2)) };
  }
  if (/^file:\/\//.test(stripped)) {
    try {
      return { ok: true, value: fileURLToPath(stripped) };
    } catch {
      return { ok: false, reason: "Refused invalid file URL path." };
    }
  }
  return { ok: true, value: stripped };
}

/**
 * Normalizes pi file tool paths mirroring pinned `dist/utils/paths.js`.
 *
 * Called by `makeWorkspacePathFromInput` for `pi-read` and `pi-mutation`.
 */
export function normalizePiFilePath(
  options: Readonly<{ rawPath: string; homeDir: string }>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const { rawPath, homeDir } = options;
  if (rawPath === "" || rawPath.includes("\0")) {
    return { ok: false, reason: "File path is empty or contains a NUL byte." };
  }
  const spaceNormalized = rawPath.replace(_UNICODE_SPACES, " ");
  const stripped = spaceNormalized.startsWith("@")
    ? spaceNormalized.slice(1)
    : spaceNormalized;
  if (stripped === "") {
    return { ok: false, reason: "File path is empty after @ prefix." };
  }
  const expanded = _expandPiPathPrefix({ stripped, homeDir });
  if (!expanded.ok) {
    return expanded;
  }
  if (expanded.value === "" || expanded.value.includes("\0")) {
    return { ok: false, reason: "Normalized path is empty or contains NUL." };
  }
  return expanded;
}

/**
 * Normalizes literal shell path inputs without pi `@` or URL rewriting.
 *
 * Called by `makeWorkspacePathFromInput` when `mode` is `"shell-literal"`.
 */
export function normalizeShellLiteralPath(
  options: Readonly<{
    rawPath: string;
    homeDir: string;
    expandLeadingTilde: boolean;
  }>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const { rawPath, homeDir, expandLeadingTilde } = options;
  if (rawPath === "" || rawPath.includes("\0")) {
    return { ok: false, reason: "Shell path is empty or contains a NUL byte." };
  }
  if (!expandLeadingTilde) {
    return { ok: true, value: rawPath };
  }
  if (rawPath === "~") {
    return { ok: true, value: homeDir };
  }
  if (rawPath.startsWith("~/")) {
    return { ok: true, value: join(homeDir, rawPath.slice(2)) };
  }
  return { ok: true, value: rawPath };
}

/** Checks whether a path exists on disk using read-only `access`. */
async function _pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the first existing pi read fallback variant (macOS screenshot space,
 * NFD, curly quotes), returning `resolvedPath` when none exist.
 *
 * Called by `makeWorkspacePathFromInput` for `pi-read` lookups.
 */
export async function findPiReadCandidateFromPath(
  resolvedPath: string,
): Promise<string> {
  if (await _pathExists(resolvedPath)) {
    return resolvedPath;
  }
  const nfd = resolvedPath.normalize("NFD");
  const candidates = [
    resolvedPath.replace(/ (AM|PM)\./gi, `${_NARROW_NO_BREAK_SPACE}$1.`),
    nfd,
    resolvedPath.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
  for (const candidate of candidates) {
    if (candidate !== resolvedPath && (await _pathExists(candidate))) {
      return candidate;
    }
  }
  return resolvedPath;
}
