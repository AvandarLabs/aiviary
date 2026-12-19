import { z } from "zod";
import {
  EVAL_HOME_DIR,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import { OMITTED_REQUEST_FIELDS } from "../baseline/baseline.ts";
import {
  ARM_SCHEMA,
  SCHEDULE_MODEL,
  SLOT_SCHEMA,
} from "../schedule/schedule.ts";

/** Current evidence persistence schema version. */
export const EVIDENCE_SCHEMA_VERSION = 1 as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^run-[a-z0-9]{4,32}$/;
const NATIVE_ID_RE =
  /^(smevals|harbor|trial|grade|pair|cal|gate)-[a-z0-9-]{4,48}$/;
const SEMVER_RE = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[a-z0-9.]{1,24})?$/;
const UTC_ISO_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/;
const CONTAINER_PATH_RE =
  /^(\/opt\/m2\/(bin|workspace)(\/[A-Za-z0-9._@+-]+){0,12}|\/run\/m2\/home(\/[A-Za-z0-9._@+-]+){0,8}|\/app)$/;
const LOGICAL_PATH_RE = /^\$(INPUTS|SCRATCH|CAMPAIGN)(\/[A-Za-z0-9._-]+){0,8}$/;
const MAX_COUNT = 1_000_000_000;
const LAUNCH_ROOT = `${EVAL_HOME_DIR}/launch`;

const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);
const GIT_SHA_SCHEMA = z.string().regex(GIT_SHA_RE);
const SEMVER_SCHEMA = z.string().regex(SEMVER_RE);
const UTC_ISO_SCHEMA = z.string().regex(UTC_ISO_RE);
const NONNEG_INT_SCHEMA = z.number().int().min(0).max(MAX_COUNT);
const SIGNED_INT_SCHEMA = z.number().int().min(-MAX_COUNT).max(MAX_COUNT);

/** Enumerated run identifier schema (lowercase prefixed token, no secrets). */
export const RUN_ID_SCHEMA = z.string().regex(RUN_ID_RE);

/** Strict deterministic container path schema (no host paths or traversal). */
export const CONTAINER_PATH_SCHEMA = z
  .string()
  .regex(CONTAINER_PATH_RE)
  .refine((value) => {
    return !value.includes("..");
  });

/** Strict logical replay path schema (`$INPUTS`, `$SCRATCH`, or `$CAMPAIGN`). */
export const LOGICAL_PATH_SCHEMA = z
  .string()
  .regex(LOGICAL_PATH_RE)
  .refine((value) => {
    return !value.includes("..");
  });

/** Enumerated persistence record kinds accepted by `saveEvidence`. */
export const EVIDENCE_KIND_SCHEMA = z.enum([
  "campaign",
  "resources",
  "attempt",
  "summary",
]);

/** Enumerated reasons explaining why a diagnostic counter is unknown. */
export const UNKNOWN_REASON_SCHEMA = z.enum([
  "unobserved",
  "stream_dropped",
  "provider_omitted",
  "timeout_before_drain",
  "drain_failed",
  "not_applicable",
  "process_killed",
  "uninstrumented",
]);

/** Tagged unknown observation (zero always requires a complete observation). */
export const UNKNOWN_OBSERVATION_SCHEMA = z.strictObject({
  status: z.literal("unknown"),
  reason: UNKNOWN_REASON_SCHEMA,
});

/** Observed non-negative integer count or tagged unknown diagnostic. */
export const OBSERVED_INT_SCHEMA = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("observed"), value: NONNEG_INT_SCHEMA }),
  UNKNOWN_OBSERVATION_SCHEMA,
]);

/** Observed signed integer delta or tagged unknown diagnostic. */
export const OBSERVED_SIGNED_INT_SCHEMA = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("observed"), value: SIGNED_INT_SCHEMA }),
  UNKNOWN_OBSERVATION_SCHEMA,
]);

/** Strict enumerated safe reason codes for attempts, grades, and summaries. */
export const REASON_CODE_SCHEMA = z.enum([
  "ok",
  "task_failed",
  "scope_violation",
  "agent_timeout",
  "supervisor_timeout",
  "harbor_timeout",
  "guard_abort",
  "missing_grade",
  "missing_reward",
  "no_tests_collected",
  "grader_failed",
  "bootstrap_failed",
  "staging_failed",
  "transport_failed",
  "accounting_incomplete",
  "drain_failed",
  "stop_unconfirmed",
  "privacy_violation",
  "wire_drift",
  "pin_mismatch",
  "pair_incomplete",
  "invalidated_peer",
  "model_unavailable",
  "process_error",
  "interrupted",
  "unknown_fault",
]);

const GATE_STATUS_SCHEMA = z.enum(["pending", "passed", "failed", "blocked"]);
const MACHINE_CLASS_SCHEMA = z.enum([
  "apple-silicon-arm64",
  "linux-x86_64",
  "linux-arm64",
  "darwin-x86_64",
  "unknown-class",
]);
const OS_SCHEMA = z.enum(["darwin", "linux"]);
const ARCH_SCHEMA = z.enum(["arm64", "x64"]);
const SIGNAL_SCHEMA = z.enum([
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGABRT",
]);
const TOOL_NAME_SCHEMA = z.enum([
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
]);
const SECTION_NAME_SCHEMA = z.enum([
  "preamble",
  "tools",
  "rules",
  "docs",
  "addendum",
  "cwd",
  "remaining",
]);
const ARGV_FLAG_SCHEMA = z.enum([
  "--extension",
  "--append-system-prompt",
  "--theme",
  "--use-theme",
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--model",
  "--models",
  "--session-dir",
  "--mode",
  "--print",
  "json",
  "magpie-legacy",
  "bare-pi",
  SCHEDULE_MODEL,
]);
const ARGV_TOKEN_SCHEMA = z.union([ARGV_FLAG_SCHEMA, CONTAINER_PATH_SCHEMA]);

const CONTROLLED_ENV_SCHEMA = z.strictObject({
  HOME: z.literal(`${LAUNCH_ROOT}/home`),
  USERPROFILE: z.literal(`${LAUNCH_ROOT}/home`),
  XDG_CONFIG_HOME: z.literal(`${LAUNCH_ROOT}/xdg/config`),
  XDG_CACHE_HOME: z.literal(`${LAUNCH_ROOT}/xdg/cache`),
  XDG_DATA_HOME: z.literal(`${LAUNCH_ROOT}/xdg/data`),
  XDG_STATE_HOME: z.literal(`${LAUNCH_ROOT}/xdg/state`),
  TMPDIR: z.literal(`${LAUNCH_ROOT}/tmp`),
  TMP: z.literal(`${LAUNCH_ROOT}/tmp`),
  TEMP: z.literal(`${LAUNCH_ROOT}/tmp`),
  PI_CODING_AGENT_DIR: z.literal(`${LAUNCH_ROOT}/agent`),
  PI_PACKAGE_DIR: z.literal(`${LAUNCH_ROOT}/package`),
  PI_OFFLINE: z.literal("1"),
  PI_SKIP_VERSION_CHECK: z.literal("1"),
  PATH: z.literal(EVAL_PATH),
  TZ: z.literal("UTC"),
  LANG: z.literal("C.UTF-8"),
  LC_ALL: z.literal("C.UTF-8"),
  TERM: z.literal("dumb"),
  NO_COLOR: z.literal("1"),
  AIVIARY_BIRD_VERSION: SEMVER_SCHEMA.optional(),
  AIVIARY_BRAND_SHA256: SHA256_SCHEMA.optional(),
});

const EMPTY_SETS_SCHEMA = z.strictObject({
  skills: z.tuple([]),
  promptTemplates: z.tuple([]),
  mcp: z.tuple([]),
  extraPlugins: z.tuple([]),
  projectInstructions: z.tuple([]),
  personalInstructions: z.tuple([]),
});

/** Strict version 1 `Campaign` schema (`campaign.json`). */
export const CAMPAIGN_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  runId: RUN_ID_SCHEMA,
  revision: GIT_SHA_SCHEMA,
  cleanInputHashes: z.strictObject({
    bareManifest: SHA256_SCHEMA,
    legacyManifest: SHA256_SCHEMA,
    comparisonManifest: SHA256_SCHEMA,
    bareGolden: SHA256_SCHEMA,
    legacyGolden: SHA256_SCHEMA,
    fixturesManifest: SHA256_SCHEMA,
    outerTasksManifest: SHA256_SCHEMA,
    scheduleManifest: SHA256_SCHEMA,
    evidenceManifest: SHA256_SCHEMA,
    tooling: SHA256_SCHEMA,
  }),
  machineClass: MACHINE_CLASS_SCHEMA,
  os: OS_SCHEMA,
  arch: ARCH_SCHEMA,
  versions: z.strictObject({
    node: SEMVER_SCHEMA,
    evalNode: SEMVER_SCHEMA,
    pnpm: SEMVER_SCHEMA,
    uv: SEMVER_SCHEMA,
    smevals: SEMVER_SCHEMA,
    harbor: SEMVER_SCHEMA,
    pi: SEMVER_SCHEMA,
    piVcc: SEMVER_SCHEMA,
    ollamaServer: SEMVER_SCHEMA,
    ollamaClient: SEMVER_SCHEMA,
    docker: SEMVER_SCHEMA,
  }),
  digests: z.strictObject({
    platform: DIGEST_SCHEMA,
    innerImage: DIGEST_SCHEMA,
    supervisorImage: DIGEST_SCHEMA,
    outerImages: z.strictObject({
      "constraints-scheduling": DIGEST_SCHEMA,
      "log-summary-date-ranges": DIGEST_SCHEMA,
      "multi-source-data-merger": DIGEST_SCHEMA,
    }),
    model: DIGEST_SCHEMA,
  }),
  configuredContext: z.number().int().min(1024).max(1_048_576),
  activeContext: z.union([
    z.number().int().min(1024).max(1_048_576),
    UNKNOWN_OBSERVATION_SCHEMA,
  ]),
  outputLimit: z.number().int().min(1).max(262_144),
  contractId: SHA256_SCHEMA,
  scheduleId: SHA256_SCHEMA,
  calibrationId: z.union([
    SHA256_SCHEMA,
    z.strictObject({ status: z.literal("pending") }),
  ]),
  gates: z.strictObject({
    L1: GATE_STATUS_SCHEMA,
    L2: GATE_STATUS_SCHEMA,
    L3: GATE_STATUS_SCHEMA,
    L4: GATE_STATUS_SCHEMA,
    L5: GATE_STATUS_SCHEMA,
  }),
  logicalRoots: z.strictObject({
    inputs: z.literal("$INPUTS"),
    scratch: z.literal("$SCRATCH"),
    campaign: z.literal("$CAMPAIGN"),
  }),
});

/** Strict version 1 `Resource` schema (elements of `resources.json`). */
export const RESOURCE_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  arm: ARM_SCHEMA,
  configId: SHA256_SCHEMA,
  wrapperArgv: z.array(ARGV_TOKEN_SCHEMA).min(2).max(16),
  childArgv: z.array(ARGV_TOKEN_SCHEMA).min(10).max(40),
  controlledEnv: CONTROLLED_ENV_SCHEMA,
  orderedResources: z
    .array(
      z.strictObject({
        order: z.number().int().min(1).max(16),
        kind: z.enum(["extension", "system-prompt", "theme"]),
        path: CONTAINER_PATH_SCHEMA.refine((value) => {
          return (
            value.startsWith(`${EVAL_WORKSPACE_ROOT}/`) ||
            value.startsWith(`${EVAL_HOME_DIR}/`)
          );
        }),
        sha256: SHA256_SCHEMA,
      }),
    )
    .max(16),
  emptySets: EMPTY_SETS_SCHEMA,
  effectiveProvider: z.strictObject({
    provider: z.literal("ollama"),
    api: z.literal("openai-completions"),
    baseUrl: z.literal("http://localhost:11434/v1"),
    model: z.literal("inkling-2-mini-128k"),
    maxTokensField: z.literal("max_tokens"),
    contextWindow: z.literal(131072),
    maxTokens: z.literal(32768),
  }),
  effectiveRequestDefaults: z.strictObject({
    model: z.literal("inkling-2-mini-128k"),
    stream: z.literal(true),
    streamIncludeUsage: z.literal(true),
    store: z.literal(false),
    maxTokens: z.literal(32768),
  }),
  omittedRequestFields: z.array(z.enum(OMITTED_REQUEST_FIELDS)).max(24),
  toolFingerprints: z
    .array(
      z.strictObject({
        name: TOOL_NAME_SCHEMA,
        sha256: SHA256_SCHEMA,
        bytes: NONNEG_INT_SCHEMA,
      }),
    )
    .min(1)
    .max(16),
  sectionFingerprints: z
    .array(
      z.strictObject({
        name: SECTION_NAME_SCHEMA,
        sha256: SHA256_SCHEMA,
        bytes: NONNEG_INT_SCHEMA,
      }),
    )
    .min(1)
    .max(16),
  resourceByteCounts: z.strictObject({
    systemPromptBytes: NONNEG_INT_SCHEMA,
    toolsTotalBytes: NONNEG_INT_SCHEMA,
    addendumBytes: NONNEG_INT_SCHEMA,
    totalBytes: NONNEG_INT_SCHEMA,
  }),
  initialServerTokens: OBSERVED_INT_SCHEMA,
  calibrationStep: z.number().int().min(0).max(8),
  calibrationLabel: z.enum([
    "bare",
    "branding",
    "theme",
    "model-lock",
    "dir-guard",
    "loop-guard",
    "vcc",
    "addendum",
    "arm-final",
  ]),
  signedCalibrationDeltas: z.strictObject({
    bytes: OBSERVED_SIGNED_INT_SCHEMA,
    serverTokens: OBSERVED_SIGNED_INT_SCHEMA,
  }),
});

/** Strict schema for `resources.json` array. */
export const RESOURCES_LIST_SCHEMA = z.array(RESOURCE_SCHEMA).min(1).max(16);

/** Strict version 1 `Execution` telemetry schema. */
export const EXECUTION_SCHEMA = z.strictObject({
  exitCode: z.union([z.number().int().min(0).max(255), z.null()]),
  signal: z.union([SIGNAL_SCHEMA, z.null()]),
  supervisorTimeout: z.boolean(),
  nativeTimeout: z.boolean(),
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

/** Strict version 1 `Grade` schema (with boolean `complete`, `timedPass`, `successAfterTimeout`). */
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

/** Strict version 1 `Attempt` schema (one JSONL row in `attempts.jsonl`). */
export const ATTEMPT_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  campaignId: RUN_ID_SCHEMA,
  slot: SLOT_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  valid: z.boolean(),
  invalidationReasons: z.array(REASON_CODE_SCHEMA).max(16),
  fixtureOrInstructionHash: DIGEST_SCHEMA,
  verifierHash: DIGEST_SCHEMA,
  configId: SHA256_SCHEMA,
  actualOrder: z.number().int().min(1).max(1000),
  warmState: z.enum(["warm", "reloaded", "cold", "unknown"]),
  reloaded: z.boolean(),
  startedAtUtc: UTC_ISO_SCHEMA,
  elapsedMs: z.number().int().min(0).max(86_400_000),
  terminationLatencyMs: OBSERVED_INT_SCHEMA,
  taskBytes: z.number().int().min(1).max(1_048_576),
  firstRequestFingerprints: FIRST_REQUEST_FINGERPRINTS_SCHEMA,
  pairedOverheadInputs: z.strictObject({
    calibrationStepBytes: OBSERVED_INT_SCHEMA,
    firstPromptTokens: OBSERVED_INT_SCHEMA,
    taskBytes: z.number().int().min(1).max(1_048_576),
  }),
  execution: EXECUTION_SCHEMA,
  grade: GRADE_SCHEMA,
});

/** Strict version 1 derived `Summary` envelope schema (`summary.json`). */
export const SUMMARY_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  runId: RUN_ID_SCHEMA,
  contractId: SHA256_SCHEMA,
  scheduleId: SHA256_SCHEMA,
  complete: z.boolean(),
  completedPairs: z.number().int().min(0).max(11),
  expectedPairs: z.literal(11),
  summarySha256: SHA256_SCHEMA,
  reasonCodes: z.array(REASON_CODE_SCHEMA).max(32),
});

/** Enumerated record kind union. */
export type EvidenceKind = z.infer<typeof EVIDENCE_KIND_SCHEMA>;

/** Tagged unknown diagnostic object. */
export type UnknownObservation = z.infer<typeof UNKNOWN_OBSERVATION_SCHEMA>;

/** Observed non-negative integer count or tagged unknown diagnostic. */
export type ObservedCount = z.infer<typeof OBSERVED_INT_SCHEMA>;

/** Observed signed integer delta or tagged unknown diagnostic. */
export type ObservedSignedCount = z.infer<typeof OBSERVED_SIGNED_INT_SCHEMA>;

/** Safe enumerated reason code. */
export type ReasonCode = z.infer<typeof REASON_CODE_SCHEMA>;

/** Validated `Campaign` record. */
export type Campaign = z.infer<typeof CAMPAIGN_SCHEMA>;

/** Validated `Resource` record. */
export type Resource = z.infer<typeof RESOURCE_SCHEMA>;

/** Validated `Execution` record. */
export type Execution = z.infer<typeof EXECUTION_SCHEMA>;

/** Validated `Grade` record. */
export type Grade = z.infer<typeof GRADE_SCHEMA>;

/** Validated `Attempt` record. */
export type Attempt = z.infer<typeof ATTEMPT_SCHEMA>;

/** Validated `Summary` envelope record. */
export type Summary = z.infer<typeof SUMMARY_SCHEMA>;
