import type { Finding } from "../records/records.types.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import { FINDING_SCHEMA } from "../records/recordsSchemaHelpers.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";
import type { FreshFileResult, VisibleRead } from "./citations.types.ts";

const _NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";

/** Validates caller `VisibleRead` records and rejects duplicate IDs. */
export function filterValidUniqueReads(
  reads: readonly VisibleRead[],
): VisibleRead[] {
  const counts = new Map<string, number>();
  reads.forEach((entry) => {
    if (
      typeof entry.toolCallId === "string" &&
      entry.toolCallId.trim() !== ""
    ) {
      counts.set(entry.toolCallId, (counts.get(entry.toolCallId) ?? 0) + 1);
    }
  });
  return reads.filter((entry) => {
    const validRange =
      typeof entry.toolCallId === "string" &&
      counts.get(entry.toolCallId) === 1 &&
      isSafePlanningRelativePath(entry.path) &&
      Number.isSafeInteger(entry.startLine) &&
      entry.startLine >= 1 &&
      Number.isSafeInteger(entry.endLine) &&
      Array.isArray(entry.lines) &&
      entry.lines.length > 0 &&
      entry.endLine === entry.startLine + entry.lines.length - 1;
    if (!validRange) {
      return false;
    }
    return entry.lines.every((line) => {
      return (
        typeof line === "string" &&
        isWellFormedUtf16(line) &&
        !line.includes("\n")
      );
    });
  });
}

/** Finds the latest valid `VisibleRead` covering `(path, line)`. */
function _findLatestCoveringRead(
  options: Readonly<{
    reads: readonly VisibleRead[];
    path: string;
    line: number;
  }>,
): VisibleRead | undefined {
  let matched: VisibleRead | undefined;
  options.reads.forEach((entry) => {
    if (
      entry.path === options.path &&
      options.line >= entry.startLine &&
      options.line <= entry.endLine
    ) {
      matched = entry;
    }
  });
  return matched;
}

/** Verifies one validated `Finding` against `reads` and fresh live lines. */
function _verifyOneFinding(
  options: Readonly<{
    finding: Readonly<Finding>;
    validReads: readonly VisibleRead[];
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): string | undefined {
  const { finding, validReads, freshByPath } = options;
  const fresh = freshByPath.get(finding.path);
  if (fresh === undefined || !fresh.ok) {
    return (
      fresh?.reason ??
      `Citation ${finding.path}:${finding.line} could not be read.`
    );
  }
  const coveringRead = _findLatestCoveringRead({
    reads: validReads,
    path: finding.path,
    line: finding.line,
  });
  if (coveringRead === undefined) {
    return `Citation ${finding.path}:${finding.line} was not visible in any stock read.`;
  }
  const visibleLine = coveringRead.lines[finding.line - coveringRead.startLine];
  const freshLine = fresh.lines[finding.line - 1];
  if (visibleLine === undefined || freshLine === undefined) {
    return `Citation ${finding.path}:${finding.line} is beyond end of file.`;
  }
  if (visibleLine !== freshLine) {
    return `Citation ${finding.path}:${finding.line} changed since it was read.`;
  }
  if (!freshLine.includes(finding.excerpt)) {
    return `Citation ${finding.path}:${finding.line} excerpt was not found on that line.`;
  }
  return undefined;
}

/** Validates findings schema and requires at least one candidate finding. */
export function parseCandidateFindings(
  findings: readonly Finding[],
): Finding[] {
  if (findings.length === 0) {
    throw new Error(
      `No grounded planning findings survived citation verification. ${_NEW_RUN_REMEDY}`,
    );
  }
  return findings.map((finding) => {
    const parsed = FINDING_SCHEMA.safeParse(finding);
    if (!parsed.success) {
      throw new Error(`Invalid planning citation shape. ${_NEW_RUN_REMEDY}`);
    }
    return parsed.data;
  });
}

/** Throws an actionable error if any finding failed or none survived. */
export function assertAllFindingsVerified(
  options: Readonly<{
    findings: readonly Finding[];
    validReads: readonly VisibleRead[];
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): void {
  const failures: string[] = [];
  let survivedCount = 0;
  options.findings.forEach((finding) => {
    const failure = _verifyOneFinding({
      finding,
      validReads: options.validReads,
      freshByPath: options.freshByPath,
    });
    if (failure === undefined) {
      survivedCount += 1;
    } else {
      failures.push(failure);
    }
  });
  if (failures.length === 0) {
    return;
  }
  if (survivedCount === 0) {
    throw new Error(
      `No grounded planning findings survived citation verification (${failures[0]}). ${_NEW_RUN_REMEDY}`,
    );
  }
  throw new Error(
    `Planning citation verification failed (${failures[0]}). ${_NEW_RUN_REMEDY}`,
  );
}
