import { isAbsolute } from "node:path";
import { isProtectedComponent } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";

/** Current schema version for Magpie planning records. */
export const PLANNING_RECORD_VERSION = 1 as const;

/** Maximum UTF-8 byte length permitted for one planning JSON payload. */
export const MAX_PLANNING_RESPONSE_BYTES = 65_536;

/** Maximum UTF-8 byte length permitted for one nonblank prose field. */
export const MAX_PROSE_BYTES = 2_048;

/** Maximum Unicode character count permitted for one question option label. */
export const MAX_OPTION_LABEL_CHARS = 120;

/** Maximum number of cited findings allowed in an exploration response. */
export const MAX_FINDINGS = 16;

/** Maximum number of questions allowed in an exploration response. */
export const MAX_QUESTIONS = 3;

/** Maximum number of acceptance criteria allowed in a draft spec. */
export const MAX_CRITERIA = 32;

/** Planning run identifier regex: the ID rule every private record shares. */
export const PLAN_RUN_ID_PATTERN = RECORD_ID_PATTERN;

/** Strict 64-character lowercase hexadecimal SHA-256 digest regex. */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Maximum number of tasks allowed in a draft implementation plan. */
export const MAX_TASKS = 32;

/** Strict regex for caller-declared check identifiers. */
export const CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;

const _WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const _FILE_SCHEME_PATTERN = /^file:/i;
const _UNICODE_SPACES_PATTERN = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;

/** Counts Unicode code points in a bounded well-formed string. */
function _countUnicodeCodePoints(text: string): number {
  return Array.from(text).length;
}

/** Checks that prose is nonblank, well-formed Unicode, and <= 2 KiB UTF-8. */
export function isValidProse(text: string): boolean {
  return (
    isWellFormedUtf16(text) &&
    text.trim().length > 0 &&
    Buffer.byteLength(text, "utf8") <= MAX_PROSE_BYTES
  );
}

/** Checks that a finding excerpt is nonblank single-line bounded Unicode. */
export function isValidExcerpt(text: string): boolean {
  return isValidProse(text) && !text.includes("\n") && !text.includes("\r");
}

/** Checks that an option label is nonblank and at most 120 Unicode chars. */
export function isValidOptionLabel(text: string): boolean {
  return (
    isValidProse(text) &&
    _countUnicodeCodePoints(text) <= MAX_OPTION_LABEL_CHARS
  );
}

/**
 * Checks lexical safety of a workspace-relative path for findings and targets.
 *
 * Rejects absolute paths, traversal, aliases, backslashes, Unicode spaces,
 * NUL/newline bytes, protected components, and `node_modules`.
 */
export function isSafePlanningRelativePath(relativePath: string): boolean {
  if (
    !isValidExcerpt(relativePath) ||
    relativePath !== relativePath.trim() ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    _UNICODE_SPACES_PATTERN.test(relativePath) ||
    isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("@") ||
    relativePath === "~" ||
    relativePath.startsWith("~/") ||
    _WINDOWS_DRIVE_PATTERN.test(relativePath) ||
    _FILE_SCHEME_PATTERN.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((segment) => {
    const normalized = segment.toLowerCase();
    return (
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      normalized !== "node_modules" &&
      !isProtectedComponent({ component: segment, isCaseInsensitive: true })
    );
  });
}
