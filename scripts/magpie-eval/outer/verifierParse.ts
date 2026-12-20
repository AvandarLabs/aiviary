import { z } from "zod";
import type { VerifierTestCounts } from "./outerTypes.ts";

const PYTEST_SESSION_START_RE = /^=+\s+test session starts\s+=+\r?$/gm;
const PYTEST_COLLECTED_LINE_RE =
  /^[ \t]*(?:collecting[^\r\n]*?[ \t]+)?collected[ \t]+([0-9]+)[ \t]+items?((?:[ \t]*\/[^\r\n]*)?)[ \t]*\r?$/gm;
const PYTEST_SUMMARY_LINE_RE =
  /^=+\s+(.+?)\s+in\s+[0-9.]+s(?:\s+\([^)]*\))?\s*=+\r?$/gm;

const CTRF_SCHEMA = z.looseObject({
  results: z.looseObject({
    summary: z.looseObject({
      tests: z.number().int().min(0),
      passed: z.number().int().min(0),
      failed: z.number().int().min(0),
      skipped: z.number().int().min(0).optional(),
      pending: z.number().int().min(0).optional(),
      other: z.number().int().min(0).optional(),
      errors: z.number().int().min(0).optional(),
    }),
  }),
});

type PytestCollectionHeader = {
  collected: number;
  deselected?: number;
  selected?: number;
};

type LocatedPytestSession = {
  prefix: string;
  summary?: RegExpExecArray;
  hasPriorSession: boolean;
};

type PytestSessionParseResult = {
  counts?: VerifierTestCounts;
  expectedSelected?: number;
  hasPriorSession: boolean;
  conflict: boolean;
};

/** Builds a compact `VerifierTestCounts`, omitting zero optional categories. */
function _buildVerifierCounts(raw: {
  collected: number;
  passed: number;
  failed: number;
  skipped: number;
  other: number;
}): VerifierTestCounts {
  return {
    collected: raw.collected,
    passed: raw.passed,
    failed: raw.failed,
    ...(raw.skipped > 0 ? { skipped: raw.skipped } : {}),
    ...(raw.other > 0 ? { other: raw.other } : {}),
  };
}

/** Extracts an optional non-negative integer count for a pytest token. */
function _extractOptionalPytestCount(
  body: string,
  pattern: RegExp,
): number | undefined {
  const match = pattern.exec(body);
  return match === null ? undefined : Number.parseInt(match[1] ?? "0", 10);
}

/** Extracts a non-negative integer count for a pytest summary token, or 0. */
function _extractPytestCategoryCount(body: string, pattern: RegExp): number {
  return _extractOptionalPytestCount(body, pattern) ?? 0;
}

/** Returns true iff text preceding the final banner shows an earlier run. */
function _hasPriorPytestSessionMarker(beforeText: string): boolean {
  if (beforeText === "") {
    return false;
  }
  return (
    [...beforeText.matchAll(PYTEST_SUMMARY_LINE_RE)].length > 0 ||
    [...beforeText.matchAll(PYTEST_COLLECTED_LINE_RE)].length > 0
  );
}

/** Locates the final pytest session and flags any earlier session. */
function _locateFinalPytestSession(text: string): LocatedPytestSession {
  const banners = [...text.matchAll(PYTEST_SESSION_START_RE)];
  const lastBanner = banners.at(-1);
  const beforeBanner =
    lastBanner === undefined ? "" : text.slice(0, lastBanner.index ?? 0);
  const hasPriorBeforeBanner =
    banners.length > 1 || _hasPriorPytestSessionMarker(beforeBanner);
  const scope =
    lastBanner === undefined
      ? text
      : text.slice((lastBanner.index ?? 0) + lastBanner[0].length);
  const summaries = [...scope.matchAll(PYTEST_SUMMARY_LINE_RE)];
  const lastSummary = summaries.at(-1);
  if (lastSummary === undefined) {
    return { prefix: scope, hasPriorSession: hasPriorBeforeBanner };
  }
  const summaryStart = lastSummary.index ?? 0;
  const tail = scope.slice(summaryStart + lastSummary[0].length);
  if ([...tail.matchAll(PYTEST_COLLECTED_LINE_RE)].length > 0) {
    return { prefix: tail, hasPriorSession: true };
  }
  const previousSummary = summaries.length >= 2 ? summaries.at(-2) : undefined;
  const afterPrevious =
    previousSummary === undefined
      ? 0
      : (previousSummary.index ?? 0) + previousSummary[0].length;
  return {
    prefix: scope.slice(afterPrevious, summaryStart),
    summary: lastSummary,
    hasPriorSession: hasPriorBeforeBanner || previousSummary !== undefined,
  };
}

/** Parses the final explicit pytest `collected N items` header in a session. */
function _parsePytestCollectionHeader(sessionPrefix: string): {
  header?: PytestCollectionHeader;
  hasPriorCollection: boolean;
} {
  const matches = [...sessionPrefix.matchAll(PYTEST_COLLECTED_LINE_RE)];
  const match = matches.at(-1);
  if (match === undefined) {
    return { hasPriorCollection: false };
  }
  const suffix = match[2] ?? "";
  return {
    header: {
      collected: Number.parseInt(match[1] ?? "0", 10),
      deselected: _extractOptionalPytestCount(
        suffix,
        /\b([0-9]+)\s+deselected\b/i,
      ),
      selected: _extractOptionalPytestCount(suffix, /\b([0-9]+)\s+selected\b/i),
    },
    hasPriorCollection: matches.length > 1,
  };
}

/** Computes `collected - deselected` and detects collection conflicts. */
function _getPytestExpectedCount(
  header: Readonly<PytestCollectionHeader> | undefined,
  summaryDeselected: number | undefined,
): { expected?: number; conflict: boolean } {
  if (header === undefined) {
    return { conflict: false };
  }
  if (
    header.deselected !== undefined &&
    summaryDeselected !== undefined &&
    header.deselected !== summaryDeselected
  ) {
    return { conflict: true };
  }
  const deselected = summaryDeselected ?? header.deselected ?? 0;
  if (deselected > header.collected) {
    return { conflict: true };
  }
  const expected = header.collected - deselected;
  if (header.selected !== undefined && header.selected !== expected) {
    return { conflict: true };
  }
  return { expected, conflict: false };
}

/** Parses test outcome categories from one anchored pytest summary body. */
function _extractPytestSummaryCategories(body: string): {
  passed: number;
  failed: number;
  skipped: number;
  other: number;
  total: number;
} {
  const passed = _extractPytestCategoryCount(body, /\b([0-9]+)\s+passed\b/i);
  const failed =
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+failed\b/i) +
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+errors?\b/i);
  const skipped = _extractPytestCategoryCount(body, /\b([0-9]+)\s+skipped\b/i);
  const other =
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+xfailed\b/i) +
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+xpassed\b/i);
  return {
    passed,
    failed,
    skipped,
    other,
    total: passed + failed + skipped + other,
  };
}

/** Builds a zero-test result for `no tests ran` or 0-selected sessions. */
function _zeroPytestSessionResult(
  hasPriorSession: boolean,
): PytestSessionParseResult {
  return {
    counts: { collected: 0, passed: 0, failed: 0 },
    expectedSelected: 0,
    hasPriorSession,
    conflict: false,
  };
}

/** Parses a final pytest session that ended without an anchored summary. */
function _parseUnanchoredPytestSession(
  session: Readonly<LocatedPytestSession>,
): PytestSessionParseResult {
  const { header, hasPriorCollection } = _parsePytestCollectionHeader(
    session.prefix,
  );
  const hasPriorSession = session.hasPriorSession || hasPriorCollection;
  if (header !== undefined) {
    const resolved = _getPytestExpectedCount(header, undefined);
    if (resolved.conflict) {
      return { hasPriorSession, conflict: true };
    }
    if (resolved.expected === 0) {
      return _zeroPytestSessionResult(hasPriorSession);
    }
    return {
      expectedSelected: resolved.expected,
      hasPriorSession,
      conflict: false,
    };
  }
  if (/\bno tests ran\b/i.test(session.prefix)) {
    return _zeroPytestSessionResult(hasPriorSession);
  }
  return { hasPriorSession, conflict: false };
}

/** Parses counts and expected selection strictly from the final session. */
function _parseFinalPytestSession(text: string): PytestSessionParseResult {
  const session = _locateFinalPytestSession(text);
  if (session.summary === undefined) {
    return _parseUnanchoredPytestSession(session);
  }
  const { header, hasPriorCollection } = _parsePytestCollectionHeader(
    session.prefix,
  );
  const hasPriorSession = session.hasPriorSession || hasPriorCollection;
  const body = session.summary[1] ?? "";
  const summaryDeselected = _extractOptionalPytestCount(
    body,
    /\b([0-9]+)\s+deselected\b/i,
  );
  const resolved = _getPytestExpectedCount(header, summaryDeselected);
  if (resolved.conflict) {
    return { hasPriorSession, conflict: true };
  }
  if (/\bno tests ran\b/i.test(body)) {
    return resolved.expected !== undefined && resolved.expected !== 0
      ? { hasPriorSession, conflict: true }
      : _zeroPytestSessionResult(hasPriorSession);
  }
  const categories = _extractPytestSummaryCategories(body);
  if (
    resolved.expected !== undefined &&
    categories.total !== resolved.expected
  ) {
    return { hasPriorSession, conflict: true };
  }
  if (categories.total === 0) {
    return resolved.expected === 0 || (summaryDeselected ?? 0) > 0
      ? _zeroPytestSessionResult(hasPriorSession)
      : { hasPriorSession, conflict: false };
  }
  return {
    counts: _buildVerifierCounts({
      collected: categories.total,
      ...categories,
    }),
    expectedSelected: resolved.expected,
    hasPriorSession,
    conflict: false,
  };
}

/** Parses optional CTRF JSON summary, separating malformed from absent. */
function _parseCtrfSummary(ctrfJson: string | undefined): {
  counts?: VerifierTestCounts;
  malformed: boolean;
} {
  if (ctrfJson === undefined) {
    return { malformed: false };
  }
  try {
    const parsed = CTRF_SCHEMA.safeParse(JSON.parse(ctrfJson));
    if (!parsed.success) {
      return { malformed: true };
    }
    const summary = parsed.data.results.summary;
    const failed = summary.failed + (summary.errors ?? 0);
    const skipped = summary.skipped ?? 0;
    const other = (summary.pending ?? 0) + (summary.other ?? 0);
    return {
      counts: _buildVerifierCounts({
        collected: summary.tests,
        passed: summary.passed,
        failed,
        skipped,
        other,
      }),
      malformed: false,
    };
  } catch {
    return { malformed: true };
  }
}

/** Returns true iff two verifier test count summaries match on all fields. */
function _verifierCountsAgree(
  left: Readonly<VerifierTestCounts>,
  right: Readonly<VerifierTestCounts>,
): boolean {
  return (
    left.collected === right.collected &&
    left.passed === right.passed &&
    left.failed === right.failed &&
    (left.skipped ?? 0) === (right.skipped ?? 0) &&
    (left.other ?? 0) === (right.other ?? 0)
  );
}

/** Reconciles all available final verifier count sources (CTRF and pytest). */
export function reconcileVerifierSources(
  options: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): { counts?: VerifierTestCounts; conflict: boolean } {
  const ctrf = _parseCtrfSummary(options.ctrfJson);
  if (ctrf.malformed) {
    return { conflict: true };
  }
  const pytest = _parseFinalPytestSession(options.stdoutText ?? "");
  if (pytest.conflict) {
    return { conflict: true };
  }
  if (ctrf.counts !== undefined && pytest.counts !== undefined) {
    return _verifierCountsAgree(ctrf.counts, pytest.counts)
      ? { counts: ctrf.counts, conflict: false }
      : { conflict: true };
  }
  if (ctrf.counts !== undefined) {
    if (
      pytest.hasPriorSession ||
      (pytest.expectedSelected !== undefined &&
        ctrf.counts.collected !== pytest.expectedSelected)
    ) {
      return { conflict: true };
    }
    return { counts: ctrf.counts, conflict: false };
  }
  if (pytest.counts !== undefined) {
    return { counts: pytest.counts, conflict: false };
  }
  if (pytest.expectedSelected !== undefined && pytest.expectedSelected > 0) {
    return { conflict: true };
  }
  return { conflict: false };
}

/**
 * Extracts and reconciles actual pytest test counts from verifier CTRF JSON
 * and/or an anchored pytest summary line (ignoring bootstrap/apt log noise),
 * returning `undefined` when sources are absent, malformed, or disagree.
 *
 * @param options Optional CTRF JSON text and/or pytest stdout log text.
 * @returns Reconciled counts or `undefined` when absent or conflicting.
 */
export function parseVerifierTestCounts(
  options: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): VerifierTestCounts | undefined {
  const reconciled = reconcileVerifierSources(options);
  return reconciled.conflict ? undefined : reconciled.counts;
}
