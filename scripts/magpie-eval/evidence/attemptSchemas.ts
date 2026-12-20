import { z } from "zod";
import { SLOT_SCHEMA } from "../schedule/schedule.ts";
import {
  DIGEST_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  NONNEG_INT_SCHEMA,
  OBSERVED_INT_SCHEMA,
  REASON_CODE_SCHEMA,
  RUN_ID_SCHEMA,
  SHA256_SCHEMA,
  UNKNOWN_OBSERVATION_SCHEMA,
  UTC_ISO_SCHEMA,
} from "./baseSchemas.ts";

const NATIVE_ID_RE =
  /^(smevals|harbor|trial|grade|pair|cal|gate)-[a-z0-9-]{4,48}$/;

const SIGNAL_SCHEMA = z.enum([
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGABRT",
]);

/** Observed execution phase reached before a fault or interruption. */
export const OBSERVED_EXECUTION_PHASE_SCHEMA = z.enum([
  "pre_launch",
  "provisioning",
  "dispatching",
  "grading",
  "reporting",
  "unknown",
]);

/** Validated observed execution phase union. */
export type ObservedExecutionPhase = z.infer<
  typeof OBSERVED_EXECUTION_PHASE_SCHEMA
>;

const OBSERVED_BOOL_SCHEMA = z.union([z.boolean(), UNKNOWN_OBSERVATION_SCHEMA]);

/** Strict version 1 `Execution` telemetry schema. */
export const EXECUTION_SCHEMA = z.strictObject({
  exitCode: z.union([z.number().int().min(0).max(255), z.null()]),
  signal: z.union([SIGNAL_SCHEMA, z.null()]),
  supervisorTimeout: OBSERVED_BOOL_SCHEMA,
  nativeTimeout: OBSERVED_BOOL_SCHEMA,
  terminalReason: z.enum([
    "normal_stop",
    "nonzero_exit",
    "signal",
    "supervisor_timeout",
    "native_timeout",
    "guard_abort",
    "launch_error",
    "transport_error",
    "drain_timeout",
    "unknown",
  ]),
  lastObservedPhase: OBSERVED_EXECUTION_PHASE_SCHEMA.optional(),
  turns: OBSERVED_INT_SCHEMA,
  requestedCalls: OBSERVED_INT_SCHEMA,
  callStarts: OBSERVED_INT_SCHEMA,
  callFailures: OBSERVED_INT_SCHEMA,
  errors: OBSERVED_INT_SCHEMA,
  guardEvents: OBSERVED_INT_SCHEMA,
  editEvents: OBSERVED_INT_SCHEMA,
  compactionEvents: OBSERVED_INT_SCHEMA,
  requests: OBSERVED_INT_SCHEMA,
  firstPromptTokens: OBSERVED_INT_SCHEMA,
  inputTokens: OBSERVED_INT_SCHEMA,
  cacheReadTokens: OBSERVED_INT_SCHEMA,
  cacheWriteTokens: OBSERVED_INT_SCHEMA,
  outputTokens: OBSERVED_INT_SCHEMA,
  interruptedRequests: OBSERVED_INT_SCHEMA,
  drainedRequests: OBSERVED_INT_SCHEMA,
  deliveredBytes: OBSERVED_INT_SCHEMA,
  counterSource: z.enum(["relay_and_pi", "relay_only", "pi_only", "none"]),
  coverage: z.enum(["complete", "partial", "missing"]),
});

/**
 * Strict version 1 `Grade` schema (with boolean `complete`, `timedPass`,
 * and `successAfterTimeout`).
 */
export const GRADE_SCHEMA = z.strictObject({
  nativeRunId: z.union([z.string().regex(NATIVE_ID_RE), z.null()]),
  nativeGradeOrTrialId: z.union([z.string().regex(NATIVE_ID_RE), z.null()]),
  collected: OBSERVED_INT_SCHEMA,
  passed: OBSERVED_INT_SCHEMA,
  failed: OBSERVED_INT_SCHEMA,
  verifierStatus: z.enum([
    "passed",
    "failed",
    "timeout",
    "error",
    "missing",
    "skipped",
  ]),
  outcome: z.enum(["pass", "fail", "timeout", "incomplete", "fault"]),
  reward: z.union([z.number().min(0).max(1).finite(), z.null()]),
  timedPass: z.boolean(),
  successAfterTimeout: z.boolean(),
  complete: z.boolean(),
  reasonCodes: z.array(REASON_CODE_SCHEMA).max(16),
});

const FIRST_REQUEST_FINGERPRINTS_SCHEMA = z.union([
  z.strictObject({
    systemPromptSha256: SHA256_SCHEMA,
    systemPromptBytes: NONNEG_INT_SCHEMA,
    toolsSha256: SHA256_SCHEMA,
    toolsBytes: NONNEG_INT_SCHEMA,
  }),
  UNKNOWN_OBSERVATION_SCHEMA,
]);

const OBSERVED_DIGEST_SCHEMA = z.union([
  DIGEST_SCHEMA,
  UNKNOWN_OBSERVATION_SCHEMA,
]);

const OBSERVED_ELAPSED_MS_SCHEMA = z.union([
  z.number().int().min(0).max(86_400_000),
  UNKNOWN_OBSERVATION_SCHEMA,
]);

const OBSERVED_TASK_BYTES_SCHEMA = z.union([
  z.number().int().min(1).max(1_048_576),
  UNKNOWN_OBSERVATION_SCHEMA,
]);

const OBSERVED_UTC_ISO_SCHEMA = z.union([
  UTC_ISO_SCHEMA,
  UNKNOWN_OBSERVATION_SCHEMA,
]);

const ATTEMPT_BASE_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  campaignId: RUN_ID_SCHEMA,
  slot: SLOT_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  valid: z.boolean(),
  invalidationReasons: z.array(REASON_CODE_SCHEMA).max(16),
  fixtureOrInstructionHash: OBSERVED_DIGEST_SCHEMA,
  verifierHash: OBSERVED_DIGEST_SCHEMA,
  configId: SHA256_SCHEMA,
  actualOrder: z.number().int().min(1).max(1000),
  warmState: z.enum(["warm", "reloaded", "cold", "unknown"]),
  reloaded: OBSERVED_BOOL_SCHEMA,
  reservedAtUtc: UTC_ISO_SCHEMA.optional(),
  startedAtUtc: OBSERVED_UTC_ISO_SCHEMA,
  elapsedMs: OBSERVED_ELAPSED_MS_SCHEMA,
  terminationLatencyMs: OBSERVED_INT_SCHEMA,
  taskBytes: OBSERVED_TASK_BYTES_SCHEMA,
  firstRequestFingerprints: FIRST_REQUEST_FINGERPRINTS_SCHEMA,
  pairedOverheadInputs: z.strictObject({
    calibrationStepBytes: OBSERVED_INT_SCHEMA,
    firstPromptTokens: OBSERVED_INT_SCHEMA,
    taskBytes: OBSERVED_TASK_BYTES_SCHEMA,
  }),
  execution: EXECUTION_SCHEMA,
  grade: GRADE_SCHEMA,
});

type ValidAttemptFieldCheck = readonly [
  predicate: (
    attempt: Readonly<z.infer<typeof ATTEMPT_BASE_SCHEMA>>,
  ) => boolean,
  path: ReadonlyArray<string | number>,
  message: string,
];

const VALID_ATTEMPT_FIELD_CHECKS: readonly ValidAttemptFieldCheck[] = [
  [
    (attempt) => {
      return typeof attempt.reloaded === "boolean";
    },
    ["reloaded"],
    "valid_attempt_requires_boolean_reloaded",
  ],
  [
    (attempt) => {
      return typeof attempt.startedAtUtc === "string";
    },
    ["startedAtUtc"],
    "valid_attempt_requires_startedAtUtc",
  ],
  [
    (attempt) => {
      return typeof attempt.elapsedMs === "number";
    },
    ["elapsedMs"],
    "valid_attempt_requires_elapsedMs",
  ],
  [
    (attempt) => {
      return typeof attempt.taskBytes === "number";
    },
    ["taskBytes"],
    "valid_attempt_requires_taskBytes",
  ],
  [
    (attempt) => {
      return (
        typeof attempt.pairedOverheadInputs.taskBytes === "number" &&
        attempt.pairedOverheadInputs.taskBytes === attempt.taskBytes
      );
    },
    ["pairedOverheadInputs", "taskBytes"],
    "valid_attempt_paired_taskBytes_mismatch",
  ],
  [
    (attempt) => {
      return typeof attempt.fixtureOrInstructionHash === "string";
    },
    ["fixtureOrInstructionHash"],
    "valid_attempt_requires_fixtureOrInstructionHash",
  ],
  [
    (attempt) => {
      return typeof attempt.verifierHash === "string";
    },
    ["verifierHash"],
    "valid_attempt_requires_verifierHash",
  ],
  [
    (attempt) => {
      return typeof attempt.execution.supervisorTimeout === "boolean";
    },
    ["execution", "supervisorTimeout"],
    "valid_attempt_requires_boolean_supervisorTimeout",
  ],
  [
    (attempt) => {
      return typeof attempt.execution.nativeTimeout === "boolean";
    },
    ["execution", "nativeTimeout"],
    "valid_attempt_requires_boolean_nativeTimeout",
  ],
];

/** Enforces observed fields and paired taskBytes equality on valid rows. */
function _validateValidAttemptFields(
  attempt: Readonly<z.infer<typeof ATTEMPT_BASE_SCHEMA>>,
  ctx: z.RefinementCtx,
): void {
  if (!attempt.valid) {
    return;
  }
  VALID_ATTEMPT_FIELD_CHECKS.forEach(([predicate, path, message]) => {
    if (!predicate(attempt)) {
      ctx.addIssue({ code: "custom", path: [...path], message });
    }
  });
}

/** Strict version 1 `Attempt` schema (one JSONL row in `attempts.jsonl`). */
export const ATTEMPT_SCHEMA = ATTEMPT_BASE_SCHEMA.superRefine(
  _validateValidAttemptFields,
);

/** Validated `Execution` record. */
export type Execution = z.infer<typeof EXECUTION_SCHEMA>;

/** Validated `Grade` record. */
export type Grade = z.infer<typeof GRADE_SCHEMA>;

/** Validated `Attempt` record. */
export type Attempt = z.infer<typeof ATTEMPT_SCHEMA>;
