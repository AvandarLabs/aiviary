import type { Finding } from "../records/records.types.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import { FINDING_SCHEMA } from "../records/recordsSchemaHelpers.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  FreshFileResult,
  PreparedFindings,
  VisibleRead,
} from "./citations.types.ts";

const _NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";

/**
 * Says that citations did not hold up, as opposed to an unreadable project.
 *
 * `failures` has the reason for each one, without advice for planning.
 */
export class CitationError extends Error {
  readonly failures: readonly string[];

  constructor(
    options: Readonly<{ message: string; failures: readonly string[] }>,
  ) {
    super(options.message);
    this.name = "CitationError";
    this.failures = options.failures;
  }
}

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

/** Requires a covering visible line containing the claimed excerpt. */
function _prepareOneFinding(
  options: Readonly<{
    finding: Readonly<Finding>;
    validReads: readonly VisibleRead[];
  }>,
): { visibleLine: string } | { reason: string } {
  const { finding, validReads } = options;
  const coveringRead = _findLatestCoveringRead({
    reads: validReads,
    path: finding.path,
    line: finding.line,
  });
  if (coveringRead === undefined) {
    return {
      reason: `Citation ${finding.path}:${finding.line} was not visible in any stock read.`,
    };
  }
  const visibleLine = coveringRead.lines[finding.line - coveringRead.startLine];
  if (visibleLine === undefined || !visibleLine.includes(finding.excerpt)) {
    return {
      reason: `Citation ${finding.path}:${finding.line} excerpt was not found on that visible line.`,
    };
  }
  return { visibleLine };
}

/** Verifies a covered finding against a fresh streamed line comparison. */
function _verifyOneFinding(
  options: Readonly<{
    finding: Readonly<Finding>;
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): string | undefined {
  const { finding, freshByPath } = options;
  const fresh = freshByPath.get(finding.path);
  if (fresh === undefined || !fresh.ok) {
    return (
      fresh?.reason ??
      `Citation ${finding.path}:${finding.line} could not be read.`
    );
  }
  const matches = fresh.lineMatches.get(finding.line);
  if (matches === undefined) {
    return `Citation ${finding.path}:${finding.line} is beyond end of file.`;
  }
  if (!matches) {
    return `Citation ${finding.path}:${finding.line} changed since it was read.`;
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

/** Throws an actionable error while preserving partial-success diagnostics. */
function _assertVerificationOutcome(
  options: Readonly<{
    failures: readonly string[];
    survivedCount: number;
  }>,
): void {
  const { failures, survivedCount } = options;
  if (failures.length === 0) {
    return;
  }
  if (survivedCount === 0) {
    throw new CitationError({
      message: `No grounded planning findings survived citation verification (${failures[0]}). ${_NEW_RUN_REMEDY}`,
      failures,
    });
  }
  throw new CitationError({
    message: `Planning citation verification failed (${failures[0]}). ${_NEW_RUN_REMEDY}`,
    failures,
  });
}

/**
 * Filters ungrounded claims before I/O and groups only needed visible lines.
 */
export function prepareFindings(
  options: Readonly<{
    findings: readonly Finding[];
    validReads: readonly VisibleRead[];
  }>,
): PreparedFindings {
  const prepared: PreparedFindings = {
    findings: [],
    failures: [],
    linesByPath: new Map(),
  };
  options.findings.forEach((finding) => {
    const result = _prepareOneFinding({
      finding,
      validReads: options.validReads,
    });
    if ("reason" in result) {
      prepared.failures.push(result.reason);
      return;
    }
    prepared.findings.push(finding);
    const lines =
      prepared.linesByPath.get(finding.path) ?? new Map<number, string>();
    lines.set(finding.line, result.visibleLine);
    prepared.linesByPath.set(finding.path, lines);
  });
  if (prepared.findings.length === 0) {
    _assertVerificationOutcome({
      failures: prepared.failures,
      survivedCount: 0,
    });
  }
  return prepared;
}

/** Throws an actionable error if any finding failed or none survived. */
export function assertAllFindingsVerified(
  options: Readonly<{
    prepared: Readonly<PreparedFindings>;
    freshByPath: ReadonlyMap<string, FreshFileResult>;
  }>,
): void {
  const failures = [...options.prepared.failures];
  let survivedCount = 0;
  options.prepared.findings.forEach((finding) => {
    const failure = _verifyOneFinding({
      finding,
      freshByPath: options.freshByPath,
    });
    if (failure === undefined) {
      survivedCount += 1;
    } else {
      failures.push(failure);
    }
  });
  _assertVerificationOutcome({ failures, survivedCount });
}
