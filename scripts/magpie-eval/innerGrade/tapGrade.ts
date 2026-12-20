import { GRADE_SCHEMA } from "../evidence/schemas.ts";
import type { Grade, ObservedCount, ReasonCode } from "../evidence/schemas.ts";
import type { InnerFixtureId } from "../fixtures/fixtures.ts";
import { EXPECTED_TEST_COUNTS } from "./innerGradeTypes.ts";
import type { GradeContainerResult, TapSummary } from "./innerGradeTypes.ts";

/** Extracts the last integer value for a TAP summary counter `# <label> N`. */
function _extractTapCounter(
  lines: readonly string[],
  label: string,
): number | undefined {
  const pattern = new RegExp(`^# ${label} ([0-9]+)$`);
  return lines.reduce<number | undefined>((acc, line) => {
    const hit = pattern.exec(line.trim());
    return hit === null ? acc : Number.parseInt(hit[1] ?? "", 10);
  }, undefined);
}

/**
 * Parses summary test counts from `node --test --test-reporter=tap` output.
 *
 * @param tapOutput Raw UTF-8 TAP output string.
 * @returns Parsed `TapSummary`, or `undefined` when TAP counters are absent.
 */
export function parseNodeTapOutput(tapOutput: string): TapSummary | undefined {
  const lines = tapOutput.split(/\r?\n/);
  const tests = _extractTapCounter(lines, "tests");
  const pass = _extractTapCounter(lines, "pass");
  const fail = _extractTapCounter(lines, "fail");
  if (tests === undefined || pass === undefined || fail === undefined) {
    return undefined;
  }
  return {
    tests,
    suites: _extractTapCounter(lines, "suites") ?? 0,
    pass,
    fail,
    cancelled: _extractTapCounter(lines, "cancelled") ?? 0,
    skipped: _extractTapCounter(lines, "skipped") ?? 0,
    todo: _extractTapCounter(lines, "todo") ?? 0,
  };
}

/** Builds an observed integer evidence count. */
function _observed(value: number): ObservedCount {
  return { status: "observed", value };
}

type BuildGradeOptions = {
  nativeRunId: string | null;
  nativeGradeOrTrialId: string | null;
  collected: ObservedCount;
  passed: ObservedCount;
  failed: ObservedCount;
  verifierStatus: Grade["verifierStatus"];
  outcome: Grade["outcome"];
  reward: number | null;
  timedPass: boolean;
  successAfterTimeout: boolean;
  complete: boolean;
  reasonCodes: ReasonCode[];
};

/** Validates and returns a schema-compliant `Grade` record. */
function _buildGrade(options: Readonly<BuildGradeOptions>): Grade {
  return GRADE_SCHEMA.parse(options);
}

/** Builds an incomplete infrastructure/grader fault `Grade`. */
export function buildIncompleteGrade(
  options: Readonly<{
    nativeRunId: string | null;
    nativeGradeOrTrialId: string | null;
    reasonCode: ReasonCode;
    verifierStatus?: Grade["verifierStatus"];
  }>,
): Grade {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: unknown,
    passed: unknown,
    failed: unknown,
    verifierStatus: options.verifierStatus ?? "error",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [options.reasonCode],
  });
}

/** Inputs required to classify a grading container execution result. */
export type ClassifyContainerResultOptions = {
  fixtureId: InnerFixtureId;
  result: Readonly<GradeContainerResult>;
  agentTimedOut: boolean;
  nativeRunId: string | null;
  nativeGradeOrTrialId: string | null;
};

/** Classifies a zero-exit TAP result against exact expected fixture counts. */
function _classifyPassingTap(
  options: Readonly<ClassifyContainerResultOptions>,
  tap: Readonly<TapSummary>,
): Grade {
  const expected = EXPECTED_TEST_COUNTS[options.fixtureId];
  const exactMatch =
    tap.tests === expected.tests &&
    tap.suites === expected.suites &&
    tap.pass === expected.tests &&
    tap.fail === 0 &&
    tap.cancelled === 0 &&
    tap.skipped === 0 &&
    tap.todo === 0;
  if (!exactMatch) {
    return buildIncompleteGrade({
      nativeRunId: options.nativeRunId,
      nativeGradeOrTrialId: options.nativeGradeOrTrialId,
      reasonCode: "no_tests_collected",
    });
  }
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: _observed(tap.tests),
    passed: _observed(tap.pass),
    failed: _observed(tap.fail),
    verifierStatus: "passed",
    outcome: "pass",
    reward: 1,
    timedPass: !options.agentTimedOut,
    successAfterTimeout: options.agentTimedOut,
    complete: true,
    reasonCodes: ["ok"],
  });
}

/** Classifies a timeout outcome into a measured task loss `Grade`. */
function _classifyTimeoutGrade(
  options: Readonly<ClassifyContainerResultOptions>,
): Grade {
  const unknownTimeout: ObservedCount = {
    status: "unknown",
    reason: "timeout_before_drain",
  };
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: unknownTimeout,
    passed: unknownTimeout,
    failed: unknownTimeout,
    verifierStatus: "timeout",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["task_failed"],
  });
}

/** Builds a measured failing `Grade` from nonzero TAP test failure counts. */
function _buildFailedTapGrade(
  options: Readonly<ClassifyContainerResultOptions>,
  tap: Readonly<TapSummary>,
): Grade {
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: _observed(tap.tests),
    passed: _observed(tap.pass),
    failed: _observed(tap.fail),
    verifierStatus: "failed",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["task_failed"],
  });
}

/** Classifies grading container output into a schema-validated `Grade`. */
export function classifyContainerResult(
  options: Readonly<ClassifyContainerResultOptions>,
): Grade {
  const { result, nativeRunId, nativeGradeOrTrialId } = options;
  if (result.cleanupFailed === true || !result.launcherStarted) {
    return buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "grader_failed",
    });
  }
  if (result.timedOut) {
    return _classifyTimeoutGrade(options);
  }
  const tap = parseNodeTapOutput(result.tapOutput);
  if (tap === undefined || tap.tests === 0) {
    return buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "no_tests_collected",
    });
  }
  if (result.exitCode === 0) {
    return _classifyPassingTap(options, tap);
  }
  if (tap.fail > 0 || tap.pass < tap.tests) {
    return _buildFailedTapGrade(options, tap);
  }
  return buildIncompleteGrade({
    nativeRunId,
    nativeGradeOrTrialId,
    reasonCode: "grader_failed",
  });
}

/** Builds a complete failing `Grade` for a recorded scope violation. */
export function buildScopeViolationGrade(
  nativeRunId: string | null,
  nativeGradeOrTrialId: string | null,
): Grade {
  const notApplicable: ObservedCount = {
    status: "unknown",
    reason: "not_applicable",
  };
  return _buildGrade({
    nativeRunId,
    nativeGradeOrTrialId,
    collected: notApplicable,
    passed: notApplicable,
    failed: notApplicable,
    verifierStatus: "failed",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["scope_violation"],
  });
}
