import {
  isKnownTreeDigest,
  type EndRecord,
  type LedgerRecord,
  type ResultRecord,
  type RunRecord,
} from "./recordsHelpers/recordsHelpers.ts";

/** Structured, validated contents parsed from one complete run ledger. */
export type ValidatedLedgerRecords = {
  run: RunRecord;
  baseline: ResultRecord[];
  completions: ResultRecord[][];
  results: ResultRecord[];
  end: EndRecord;
};

type GroupedPasses = {
  baseline: ResultRecord[];
  completions: ResultRecord[][];
};

/** Checks exact key-value equality between two omission count records. */
export function areOmissionsEqual(
  options: Readonly<{
    left: Readonly<Record<string, number>>;
    right: Readonly<Record<string, number>>;
  }>,
): boolean {
  const leftEntries = Object.entries(options.left);
  const rightKeys = Object.keys(options.right);
  if (leftEntries.length !== rightKeys.length) {
    return false;
  }
  return leftEntries.every(([key, count]) => {
    return Object.hasOwn(options.right, key) && options.right[key] === count;
  });
}

/** Verifies the recorded Run row matches the expected run metadata exactly. */
function _assertRunMatchesExpected(
  options: Readonly<{ actual: RunRecord; expected: RunRecord }>,
): void {
  const { actual, expected } = options;
  const checksMatch =
    actual.checks.length === expected.checks.length &&
    actual.checks.every((check, index) => {
      const expectedCheck = expected.checks[index];
      return (
        expectedCheck !== undefined &&
        check.id === expectedCheck.id &&
        check.command === expectedCheck.command
      );
    });
  if (
    actual.runId !== expected.runId ||
    actual.cwd !== expected.cwd ||
    actual.cwdIdentity.dev !== expected.cwdIdentity.dev ||
    actual.cwdIdentity.ino !== expected.cwdIdentity.ino ||
    actual.sourceMode !== expected.sourceMode ||
    !areOmissionsEqual({ left: actual.omissions, right: expected.omissions }) ||
    actual.manifest !== expected.manifest ||
    actual.manifestIdentity.dev !== expected.manifestIdentity.dev ||
    actual.manifestIdentity.ino !== expected.manifestIdentity.ino ||
    actual.manifestSha256 !== expected.manifestSha256 ||
    actual.declarationDigest !== expected.declarationDigest ||
    actual.startedAt !== expected.startedAt ||
    !checksMatch
  ) {
    throw new Error("Ledger Run record does not match the expected run.");
  }
}

/** Checks that one pass's rows form an ordered prefix of declared checks. */
function _assertOrderedCheckPrefix(
  options: Readonly<{
    passRows: readonly ResultRecord[];
    expectedRun: RunRecord;
  }>,
): void {
  const { passRows, expectedRun } = options;
  if (passRows.length > expectedRun.checks.length) {
    throw new Error("Ledger pass contains more results than declared checks.");
  }
  const matchesOrder = passRows.every((row, index) => {
    return row.id === expectedRun.checks[index]?.id;
  });
  if (!matchesOrder) {
    throw new Error("Ledger pass check IDs are out of declaration order.");
  }
}

/**
 * Verifies one pass is complete, ordered, and stable on a single known tree
 * digest with ordinary exits and no lost spills, returning that digest.
 *
 * Shared by `validateLedgerRecordSequence` and historical baseline validation.
 */
export function assertCompleteStablePass(
  options: Readonly<{
    passRows: readonly ResultRecord[];
    expectedRun: RunRecord;
    label: string;
  }>,
): string {
  const { passRows, expectedRun, label } = options;
  _assertOrderedCheckPrefix({ passRows, expectedRun });
  if (passRows.length !== expectedRun.checks.length) {
    throw new Error(`Ledger ${label} pass is missing declared checks.`);
  }
  const passDigest = passRows[0]?.beforeDigest;
  if (passDigest === undefined || !isKnownTreeDigest(passDigest)) {
    throw new Error(`Ledger ${label} pass lacks a known tree digest.`);
  }
  const isStable = passRows.every((row) => {
    return (
      row.exitCode !== undefined &&
      row.failureKind === undefined &&
      row.spill.status !== "lost" &&
      row.beforeDigest === passDigest &&
      row.afterDigest === passDigest
    );
  });
  if (!isStable) {
    throw new Error(
      `Ledger ${label} pass is incomplete, unstable, or lost spill evidence.`,
    );
  }
  return passDigest;
}

/** Groups result rows into strictly consecutive baseline/completion runs. */
function _groupConsecutivePasses(
  options: Readonly<{
    results: readonly ResultRecord[];
    expectedRun: RunRecord;
  }>,
): GroupedPasses {
  const { results, expectedRun } = options;
  const baseline: ResultRecord[] = [];
  const completions: ResultRecord[][] = [];
  let currentAttempt = -1;

  results.forEach((row) => {
    if (currentAttempt === -1) {
      if (row.phase !== "baseline" || row.attempt !== 0) {
        throw new Error("Ledger results must begin with baseline attempt 0.");
      }
      currentAttempt = 0;
      baseline.push(row);
      return;
    }
    if (row.attempt === currentAttempt) {
      if (currentAttempt === 0) {
        baseline.push(row);
      } else {
        completions[currentAttempt - 1]?.push(row);
      }
      return;
    }
    if (row.attempt === currentAttempt + 1 && row.phase === "completion") {
      currentAttempt = row.attempt;
      completions.push([row]);
      return;
    }
    throw new Error("Ledger attempts are mixed, repeated, or non-consecutive.");
  });

  if (baseline.length > 0) {
    _assertOrderedCheckPrefix({ passRows: baseline, expectedRun });
  }
  completions.forEach((passRows) => {
    _assertOrderedCheckPrefix({ passRows, expectedRun });
  });
  return { baseline, completions };
}

/** Validates every pass preceding the final pass is complete and stable. */
function _assertPriorPassesCompleteAndStable(
  options: Readonly<{ grouped: GroupedPasses; expectedRun: RunRecord }>,
): void {
  const { grouped, expectedRun } = options;
  if (grouped.completions.length === 0) {
    return;
  }
  assertCompleteStablePass({
    passRows: grouped.baseline,
    expectedRun,
    label: "baseline",
  });
  grouped.completions.slice(0, -1).forEach((passRows, index) => {
    assertCompleteStablePass({
      passRows,
      expectedRun,
      label: `completion attempt ${index + 1}`,
    });
  });
}

/** Validates the final End row against the grouped baseline and completions. */
function _assertEndConsistentWithPasses(
  options: Readonly<{
    grouped: GroupedPasses;
    expectedRun: RunRecord;
    end: EndRecord;
  }>,
): void {
  const { grouped, expectedRun, end } = options;
  const lastAttemptNumber = grouped.completions.length;
  if (end.finalAttempt !== lastAttemptNumber) {
    throw new Error("Ledger End finalAttempt does not match recorded passes.");
  }
  if (end.verdict === "unverified") {
    return;
  }
  const finalCompletion = grouped.completions[lastAttemptNumber - 1];
  if (finalCompletion === undefined) {
    throw new Error("Verified or failed ledger requires a completion pass.");
  }
  const finalPassDigest = assertCompleteStablePass({
    passRows: finalCompletion,
    expectedRun,
    label: `completion attempt ${lastAttemptNumber}`,
  });
  if (end.finalDigest !== finalPassDigest) {
    throw new Error(
      "Ledger End finalDigest does not match final completion digest.",
    );
  }
  const allZero = finalCompletion.every((row) => {
    return row.exitCode === 0;
  });
  if (end.verdict === "verified" && !allZero) {
    throw new Error("Verified ledger requires all-zero final check exits.");
  }
  if (end.verdict === "failed" && allZero) {
    throw new Error(
      "Failed ledger requires at least one nonzero final check exit.",
    );
  }
}

/**
 * Validates incremental append consistency before writing a new Result row.
 *
 * Called by `ledger.append` to reject mixed attempts, out-of-order IDs, or
 * advancing past an incomplete or unstable pass.
 */
export function validateIncrementalResult(
  options: Readonly<{
    run: RunRecord;
    previousResults: readonly ResultRecord[];
    nextResult: ResultRecord;
  }>,
): void {
  const combined = [...options.previousResults, options.nextResult];
  const grouped = _groupConsecutivePasses({
    results: combined,
    expectedRun: options.run,
  });
  _assertPriorPassesCompleteAndStable({ grouped, expectedRun: options.run });
}

/**
 * Validates the complete record sequence of a finalized `ledger.jsonl` file
 * against the expected Run metadata and returns structured baseline,
 * completions, and End rows.
 *
 * Shared by `ledger.finish` (before and after write) and `readEvidence`.
 */
export function validateLedgerRecordSequence(
  options: Readonly<{
    records: readonly LedgerRecord[];
    expectedRun: RunRecord;
  }>,
): ValidatedLedgerRecords {
  const { records, expectedRun } = options;
  if (records.length < 2) {
    throw new Error("Ledger must contain a Run row and a terminal End row.");
  }
  const firstRecord = records[0];
  const lastRecord = records[records.length - 1];
  if (firstRecord?.type !== "run" || lastRecord?.type !== "end") {
    throw new Error("Ledger must begin with Run and terminate with End.");
  }
  _assertRunMatchesExpected({ actual: firstRecord, expected: expectedRun });
  const middleRecords = records.slice(1, -1);
  const results = middleRecords.map((record) => {
    if (record.type !== "result") {
      throw new Error(
        "Ledger contains duplicate Run or End rows inside the body.",
      );
    }
    return record;
  });
  const grouped = _groupConsecutivePasses({ results, expectedRun });
  _assertPriorPassesCompleteAndStable({ grouped, expectedRun });
  _assertEndConsistentWithPasses({ grouped, expectedRun, end: lastRecord });
  return {
    run: firstRecord,
    baseline: grouped.baseline,
    completions: grouped.completions,
    results,
    end: lastRecord,
  };
}
