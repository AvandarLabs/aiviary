import type { z } from "zod";

const _MAX_DIAGNOSTIC_PATH_SEGMENTS = 8;
const _MAX_DIAGNOSTIC_SEGMENT_CHARS = 48;
const _MAX_DIAGNOSTIC_PATH_CHARS = 120;
const _MAX_UNION_DETAIL_CHARS = 140;
const _MAX_DIAGNOSTIC_CHARS = 320;
const _VERIFICATION_LINK_ALTERNATIVES =
  "expected { criterionId, checkId } or { criterionId, manual: { steps, expected } }";
const _IDENTIFIER_SEGMENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type ZodIssueItem = z.ZodError["issues"][number];

/** Bounds a diagnostic string to `maxChars` code units. */
function _boundDiagnostic(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/** Replaces ASCII and C1 control code points with `?` in path segments. */
function _replaceControlChars(text: string): string {
  return Array.from(text)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? "?" : character;
    })
    .join("");
}

/** Formats one bounded schema path segment safely without control chars. */
function _formatPathSegment(segment: PropertyKey, isFirst: boolean): string {
  if (typeof segment === "number") {
    return `[${segment}]`;
  }
  const rawKey = typeof segment === "symbol" ? segment.toString() : segment;
  const cleaned = _replaceControlChars(rawKey);
  const bounded = _boundDiagnostic(cleaned, _MAX_DIAGNOSTIC_SEGMENT_CHARS);
  if (_IDENTIFIER_SEGMENT_PATTERN.test(bounded)) {
    return isFirst ? bounded : `.${bounded}`;
  }
  return `[${JSON.stringify(bounded)}]`;
}

/** Formats a bounded dotted/indexed schema path from Zod issue segments. */
function _formatSchemaPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "";
  }
  const limited = path.slice(0, _MAX_DIAGNOSTIC_PATH_SEGMENTS);
  const formatted = limited
    .map((segment, index) => {
      return _formatPathSegment(segment, index === 0);
    })
    .join("");
  const suffix = path.length > _MAX_DIAGNOSTIC_PATH_SEGMENTS ? "..." : "";
  return _boundDiagnostic(`${formatted}${suffix}`, _MAX_DIAGNOSTIC_PATH_CHARS);
}

/** Returns `true` when `path` points to a task verification link element. */
function _isVerificationLinkPath(path: readonly PropertyKey[]): boolean {
  return (
    path.length === 5 &&
    path[0] === "plan" &&
    path[1] === "tasks" &&
    typeof path[2] === "number" &&
    path[3] === "links" &&
    typeof path[4] === "number"
  );
}

/** Picks the unique union branch lacking `unrecognized_keys`, if any. */
function _pickMatchedUnionBranch(
  branches: ReadonlyArray<readonly ZodIssueItem[]>,
): readonly ZodIssueItem[] | undefined {
  const cleanBranches = branches.filter((branch) => {
    return (
      branch.length > 0 &&
      !branch.some((entry) => {
        return entry.code === "unrecognized_keys";
      })
    );
  });
  return cleanBranches.length === 1 ? cleanBranches[0] : undefined;
}

/** Formats one nested union branch issue with bounded sub-path and text. */
function _formatUnionSubIssue(
  issue: Readonly<ZodIssueItem> | undefined,
): string | undefined {
  if (issue === undefined) {
    return undefined;
  }
  const subPath = _formatSchemaPath(issue.path);
  const rawDetail =
    subPath === "" ? issue.message : `${subPath}: ${issue.message}`;
  return _boundDiagnostic(rawDetail, _MAX_UNION_DETAIL_CHARS);
}

/** Formats a Zod `invalid_union` issue with path and expected options. */
function _formatUnionIssue(
  issue: Readonly<Extract<ZodIssueItem, { code: "invalid_union" }>>,
): string {
  const pathText = _formatSchemaPath(issue.path);
  const prefix = pathText === "" ? "" : `at ${pathText}: `;
  if (_isVerificationLinkPath(issue.path)) {
    const matchedBranch = _pickMatchedUnionBranch(issue.errors);
    const detail = _formatUnionSubIssue(matchedBranch?.[0]);
    const body =
      detail === undefined
        ? _VERIFICATION_LINK_ALTERNATIVES
        : `${_VERIFICATION_LINK_ALTERNATIVES} (${detail})`;
    return _boundDiagnostic(`${prefix}${body}`, _MAX_DIAGNOSTIC_CHARS);
  }
  const fallbackBranch =
    _pickMatchedUnionBranch(issue.errors) ?? issue.errors[0];
  const detail = _formatUnionSubIssue(fallbackBranch?.[0]) ?? issue.message;
  return _boundDiagnostic(`${prefix}${detail}`, _MAX_DIAGNOSTIC_CHARS);
}

/** Formats one Zod validation issue with bounded schema path and details. */
export function formatZodIssue(
  issue: Readonly<ZodIssueItem> | undefined,
): string {
  if (issue === undefined) {
    return "Schema validation failed.";
  }
  if (issue.code === "invalid_union") {
    return _formatUnionIssue(issue);
  }
  const pathText = _formatSchemaPath(issue.path);
  const raw =
    pathText === "" ? issue.message : `at ${pathText}: ${issue.message}`;
  return _boundDiagnostic(raw, _MAX_DIAGNOSTIC_CHARS);
}
