import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  GRADE_SCHEMA,
  REASON_CODE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Execution,
  Grade,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import type { Fixture } from "../fixtures/fixtures.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  pathExistsNoFollow,
  readRegularNoFollow,
} from "../shared/fsNoFollow.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import {
  DEFAULT_CAMPAIGN_ID,
  DEFAULT_CONFIG_ID,
  DEFAULT_GRADER_NAME,
  SMEVALS_GRADE_YAML_SCHEMA,
  SMEVALS_RUN_YAML_SCHEMA,
} from "./innerTypes.ts";
import type {
  RunInnerOptions,
  SmevalsGradeRecord,
  SmevalsRunRecord,
} from "./innerTypes.ts";

/** Reads a canonical regular file without following symlinks. */
async function _readCanonicalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer> {
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return readRegularNoFollow(filePath, label);
}

/** Parses immutable `run.yaml` from `runDir` without following symlinks. */
export async function readSmevalsRunYaml(
  runDir: string,
): Promise<SmevalsRunRecord | undefined> {
  const runYamlPath = join(runDir, "run.yaml");
  if (!(await pathExistsNoFollow(runYamlPath))) {
    return undefined;
  }
  const bytes = await _readCanonicalRegularFile(runYamlPath, "run.yaml");
  try {
    const parsed = SMEVALS_RUN_YAML_SCHEMA.safeParse(
      parseYaml(bytes.toString("utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Parses immutable `grades/default/grade.yaml` without following symlinks. */
export async function readSmevalsGradeYaml(
  runDir: string,
): Promise<SmevalsGradeRecord | undefined> {
  const gradePath = join(runDir, "grades", DEFAULT_GRADER_NAME, "grade.yaml");
  if (!(await pathExistsNoFollow(gradePath))) {
    return undefined;
  }
  const bytes = await _readCanonicalRegularFile(gradePath, "grade.yaml");
  try {
    const parsed = SMEVALS_GRADE_YAML_SCHEMA.safeParse(
      parseYaml(bytes.toString("utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts an allowlisted integer metric from checker metrics. */
function _metricToObserved(
  metrics: Readonly<Record<string, number | boolean>> | undefined,
  key: string,
): ObservedCount {
  const value = metrics?.[key];
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { status: "observed", value };
  }
  return { status: "unknown", reason: "unobserved" };
}

/** Filters checker/grade tags down to allowlisted `ReasonCode` values. */
function _extractSafeReasonCodes(
  tags: readonly string[] | undefined,
  fallback: ReasonCode,
): ReasonCode[] {
  const safe = (tags ?? []).flatMap((tag) => {
    const parsed = REASON_CODE_SCHEMA.safeParse(tag);
    return parsed.success ? [parsed.data] : [];
  });
  return safe.length > 0 ? [...new Set(safe)] : [fallback];
}

/** Inputs required to reconcile native `grade.yaml` with parent execution. */
export type ReconcileGradeOptions = {
  execution: Readonly<Execution>;
  gradeRecord: Readonly<SmevalsGradeRecord> | undefined;
  nativeRunId: string;
  nativeGradeId: string | null;
};

/** Builds a missing-grade incomplete `Grade` record. */
function _buildMissingNativeGrade(nativeRunId: string): Grade {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  return GRADE_SCHEMA.parse({
    nativeRunId,
    nativeGradeOrTrialId: null,
    collected: unknown,
    passed: unknown,
    failed: unknown,
    verifierStatus: "missing",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: ["missing_grade"],
  });
}

/** Builds an incomplete-checker `Grade` record when score is null. */
function _buildIncompleteNativeGrade(
  options: Readonly<ReconcileGradeOptions>,
  gradeRecord: Readonly<SmevalsGradeRecord>,
  metrics: Readonly<Record<string, number | boolean>> | undefined,
): Grade {
  return GRADE_SCHEMA.parse({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeId,
    collected: _metricToObserved(metrics, "tests_collected"),
    passed: _metricToObserved(metrics, "tests_passed"),
    failed: _metricToObserved(metrics, "tests_failed"),
    verifierStatus: "error",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: _extractSafeReasonCodes(
      gradeRecord.tags ?? gradeRecord.checks?.[0]?.tags,
      "grader_failed",
    ),
  });
}

/** Reconciles native `grade.yaml` with parent execution status into `Grade`. */
export function reconcileNativeGrade(
  options: Readonly<ReconcileGradeOptions>,
): Grade {
  const { execution, gradeRecord, nativeRunId, nativeGradeId } = options;
  if (gradeRecord === undefined) {
    return _buildMissingNativeGrade(nativeRunId);
  }
  const check = gradeRecord.checks?.[0];
  const metrics = check?.metrics;
  const score = gradeRecord.score ?? check?.score ?? null;
  if (metrics?.complete === false || score === null) {
    return _buildIncompleteNativeGrade(options, gradeRecord, metrics);
  }
  const agentTimedOut =
    execution.supervisorTimeout === true || execution.nativeTimeout === true;
  const cleanAgentStop =
    execution.exitCode === 0 &&
    execution.terminalReason === "normal_stop" &&
    !agentTimedOut &&
    execution.coverage === "complete";
  const isPass = gradeRecord.outcome === "pass" && score === 1;
  return GRADE_SCHEMA.parse({
    nativeRunId,
    nativeGradeOrTrialId: nativeGradeId,
    collected: _metricToObserved(metrics, "tests_collected"),
    passed: _metricToObserved(metrics, "tests_passed"),
    failed: _metricToObserved(metrics, "tests_failed"),
    verifierStatus: isPass
      ? "passed"
      : metrics?.timed_out === true
        ? "timeout"
        : "failed",
    outcome: isPass ? "pass" : "fail",
    reward: isPass ? 1 : 0,
    timedPass: isPass && cleanAgentStop,
    successAfterTimeout: isPass && agentTimedOut,
    complete: true,
    reasonCodes: isPass
      ? ["ok"]
      : _extractSafeReasonCodes(gradeRecord.tags ?? check?.tags, "task_failed"),
  });
}

/** Inputs required to assemble a schema-validated inner `Attempt`. */
export type BuildInnerAttemptOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  slotResult: Readonly<RunSlotResult>;
  grade: Readonly<Grade>;
  runRecord: Readonly<SmevalsRunRecord> | undefined;
};

/** Validates immutable `run.yaml` identity matches the scheduled slot. */
function _runRecordMatchesSlot(
  runRecord: Readonly<SmevalsRunRecord> | undefined,
  slot: Readonly<Slot>,
): boolean {
  if (runRecord === undefined) {
    return false;
  }
  const taskName =
    typeof runRecord.task === "string" ? runRecord.task : runRecord.task.name;
  return (
    taskName === slot.task &&
    runRecord.config.name === slot.arm &&
    runRecord.config.model === slot.model
  );
}

/** Collects invalidation reasons from parent telemetry and native records. */
function _collectInnerInvalidations(
  input: Readonly<BuildInnerAttemptOptions>,
): ReasonCode[] {
  const reasons = new Set<ReasonCode>(input.slotResult.failureReasons);
  if (!_runRecordMatchesSlot(input.runRecord, input.slot)) {
    reasons.add("pin_mismatch");
  }
  if (!input.slotResult.stopConfirmed) {
    reasons.add("stop_unconfirmed");
  }
  if (input.slotResult.execution.coverage !== "complete") {
    reasons.add("accounting_incomplete");
  }
  if (!input.grade.complete) {
    input.grade.reasonCodes.forEach((code) => {
      reasons.add(code);
    });
  }
  return [...reasons];
}

/** Builds first-request fingerprints and paired overhead fields. */
function _buildFirstRequestFields(
  slotResult: Readonly<RunSlotResult>,
  taskBytes: number,
): Pick<Attempt, "firstRequestFingerprints" | "pairedOverheadInputs"> {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  const initial = slotResult.initial;
  return {
    firstRequestFingerprints:
      initial === undefined
        ? unknown
        : {
            systemPromptSha256: initial.systemPromptSha256,
            systemPromptBytes: initial.systemPromptBytes,
            toolsSha256: initial.toolsSha256,
            toolsBytes: initial.toolsTotalBytes,
          },
    pairedOverheadInputs: {
      calibrationStepBytes:
        initial === undefined
          ? unknown
          : {
              status: "observed",
              value: initial.resourceByteCounts.totalBytes,
            },
      firstPromptTokens: slotResult.execution.firstPromptTokens,
      taskBytes,
    },
  };
}

/** Assembles and schema-validates the final inner `Attempt` row. */
export function assembleInnerAttempt(
  input: Readonly<BuildInnerAttemptOptions>,
): Attempt {
  const { options, slot, fixture, slotResult, grade } = input;
  const reasons = _collectInnerInvalidations(input);
  const taskBytes = Buffer.byteLength(fixture.prompt, "utf8");
  const requestFields = _buildFirstRequestFields(slotResult, taskBytes);
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId: options.campaignId ?? DEFAULT_CAMPAIGN_ID,
    slot,
    attemptGroup: options.attemptGroup ?? 1,
    valid: reasons.length === 0,
    invalidationReasons: reasons,
    fixtureOrInstructionHash: `sha256:${fixture.publicTreeHash}`,
    verifierHash: `sha256:${fixture.verifierHash}`,
    configId: options.configId ?? DEFAULT_CONFIG_ID,
    actualOrder: options.actualOrder ?? slot.order,
    warmState: slotResult.warmState,
    reloaded: slotResult.reloaded,
    startedAtUtc: slotResult.startedAtUtc,
    elapsedMs: slotResult.elapsedMs,
    terminationLatencyMs: {
      status: "observed",
      value: slotResult.terminationLatencyMs,
    },
    taskBytes,
    ...requestFields,
    execution: slotResult.execution,
    grade,
  });
}
