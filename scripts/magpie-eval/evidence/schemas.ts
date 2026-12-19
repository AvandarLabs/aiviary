import { z } from "zod";
import {
  buildArmArgv,
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  COMMON_EVAL_FLAGS,
  OMITTED_REQUEST_FIELDS,
} from "../baseline/baseline.ts";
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
const LOGICAL_PATH_RE = /^\$(INPUTS|SCRATCH|CAMPAIGN)(\/[A-Za-z0-9._-]+){0,8}$/;
const MAX_COUNT = 1_000_000_000;
const LAUNCH_ROOT = `${EVAL_HOME_DIR}/launch` as const;
const SESSION_DIR_PATH = `${EVAL_HOME_DIR}/agent/sessions/--app--` as const;
const BARE_WRAPPER_PATH =
  `${EVAL_WORKSPACE_ROOT}/scripts/magpie-eval/barePi/main.ts` as const;
const LEGACY_WRAPPER_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/src/main.ts` as const;
const BRANDING_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/packages/core/extensions/branding.ts` as const;
const MODEL_LOCK_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/extensions/magpieModelLock.ts` as const;
const READ_DIR_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/read-dir-redirect.ts` as const;
const LOOP_ABORT_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/repetition-loop-abort.ts` as const;
const LEGACY_SYSTEM_MD_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md` as const;
const LEGACY_THEME_PATH =
  `${LAUNCH_ROOT}/agent/themes/magpie-legacy.json` as const;

/** Exact pinned container path to `@earendil-works/pi-coding-agent` CLI entry. */
export const PINNED_PI_BIN_PATH =
  `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/@earendil-works+pi-coding-agent@1.8.0_@smithy+signature-v4@5.7.5_google-auth-library@10.9.1_ws@8.22.1_zod@4.1.12/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js` as const;

/** Exact pinned container path to `@sting8k/pi-vcc` extension entry. */
export const PINNED_VCC_ENTRY_PATH =
  `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/@sting8k+pi-vcc@0.13.1_@earendil-works+pi-coding-agent@1.8.0_@smithy+signature-v4@5.7.5_850e2922d308d572401124a642acd544/node_modules/@sting8k/pi-vcc/index.ts` as const;

const ALLOWED_EXTENSION_PATHS = [
  BRANDING_EXT_PATH,
  MODEL_LOCK_EXT_PATH,
  READ_DIR_EXT_PATH,
  LOOP_ABORT_EXT_PATH,
  PINNED_VCC_ENTRY_PATH,
] as const;

/** Closed allowlist of exact deterministic container paths (no wildcards). */
export const ALLOWED_CONTAINER_PATHS = [
  EVAL_NODE_PATH,
  BARE_WRAPPER_PATH,
  LEGACY_WRAPPER_PATH,
  PINNED_PI_BIN_PATH,
  ...ALLOWED_EXTENSION_PATHS,
  LEGACY_SYSTEM_MD_PATH,
  LEGACY_THEME_PATH,
  SESSION_DIR_PATH,
  EVAL_CWD,
  `${LAUNCH_ROOT}/home`,
  `${LAUNCH_ROOT}/xdg/config`,
  `${LAUNCH_ROOT}/xdg/cache`,
  `${LAUNCH_ROOT}/xdg/data`,
  `${LAUNCH_ROOT}/xdg/state`,
  `${LAUNCH_ROOT}/tmp`,
  `${LAUNCH_ROOT}/agent`,
  `${LAUNCH_ROOT}/package`,
] as const;

/** Ordered calibration probe labels matching Task 16's incremental sequence. */
export const CALIBRATION_PROBE_LABELS = [
  "bare",
  "branding",
  "theme",
  "model-lock",
  "dir-guard",
  "loop-guard",
  "vcc",
  "addendum",
] as const;

/** All valid `Resource.calibrationLabel` values (probes plus `arm-final`). */
export const CALIBRATION_LABELS = [
  ...CALIBRATION_PROBE_LABELS,
  "arm-final",
] as const;

const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);
const GIT_SHA_SCHEMA = z.string().regex(GIT_SHA_RE);
const SEMVER_SCHEMA = z.string().regex(SEMVER_RE);
const UTC_ISO_SCHEMA = z.string().regex(UTC_ISO_RE);
const NONNEG_INT_SCHEMA = z.number().int().min(0).max(MAX_COUNT);
const SIGNED_INT_SCHEMA = z.number().int().min(-MAX_COUNT).max(MAX_COUNT);

/** Enumerated run identifier schema (lowercase prefixed token, no secrets). */
export const RUN_ID_SCHEMA = z.string().regex(RUN_ID_RE);

/** Strict closed-enum deterministic container path schema (no wildcards). */
export const CONTAINER_PATH_SCHEMA = z.enum(ALLOWED_CONTAINER_PATHS);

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
const EXTENSION_PATH_SCHEMA = z.enum(ALLOWED_EXTENSION_PATHS);
const CALIBRATION_LABEL_SCHEMA = z.enum(CALIBRATION_LABELS);

/** Valid incremental calibration probe label (`bare` through `addendum`). */
export type CalibrationProbeLabel = (typeof CALIBRATION_PROBE_LABELS)[number];

/** Valid `Resource.calibrationLabel` union. */
export type CalibrationLabel = z.infer<typeof CALIBRATION_LABEL_SCHEMA>;

/** Allowlisted argv token string type for `wrapperArgv` and `childArgv`. */
export type ArgvToken = z.infer<typeof ARGV_TOKEN_SCHEMA>;

type ExtensionPath = (typeof ALLOWED_EXTENSION_PATHS)[number];

/** Expected `(kind, path)` entry for one ordered resource in a calibration step. */
export type OrderedResourceTemplate =
  | { kind: "extension"; path: ExtensionPath }
  | { kind: "system-prompt"; path: typeof LEGACY_SYSTEM_MD_PATH }
  | { kind: "theme"; path: typeof LEGACY_THEME_PATH };

type ProbeMembership = {
  extensions: readonly ExtensionPath[];
  hasAddendum: boolean;
  hasTheme: boolean;
};

const PROBE_MEMBERSHIP: Readonly<
  Record<CalibrationProbeLabel, ProbeMembership>
> = {
  bare: { extensions: [], hasAddendum: false, hasTheme: false },
  branding: {
    extensions: [BRANDING_EXT_PATH],
    hasAddendum: false,
    hasTheme: false,
  },
  theme: {
    extensions: [BRANDING_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "model-lock": {
    extensions: [BRANDING_EXT_PATH, MODEL_LOCK_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "dir-guard": {
    extensions: [BRANDING_EXT_PATH, MODEL_LOCK_EXT_PATH, READ_DIR_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "loop-guard": {
    extensions: [
      BRANDING_EXT_PATH,
      MODEL_LOCK_EXT_PATH,
      READ_DIR_EXT_PATH,
      LOOP_ABORT_EXT_PATH,
    ],
    hasAddendum: false,
    hasTheme: true,
  },
  vcc: {
    extensions: ALLOWED_EXTENSION_PATHS,
    hasAddendum: false,
    hasTheme: true,
  },
  addendum: {
    extensions: ALLOWED_EXTENSION_PATHS,
    hasAddendum: true,
    hasTheme: true,
  },
};

/**
 * Returns the exact canonical ordered child argv for a calibration probe label
 * (or final arm launch), keeping `--theme`/`--use-theme` after the addendum.
 *
 * @param label Incremental calibration probe label.
 * @returns Exact ordered array of allowlisted argv tokens.
 */
export function buildCalibrationChildArgv(
  label: CalibrationProbeLabel,
): ArgvToken[] {
  const member = PROBE_MEMBERSHIP[label];
  const extFlags: ArgvToken[] = member.extensions.flatMap((extPath) => {
    return ["--extension", extPath] as const;
  });
  const addendumFlags: ArgvToken[] = member.hasAddendum
    ? ["--append-system-prompt", LEGACY_SYSTEM_MD_PATH]
    : [];
  const themeFlags: ArgvToken[] = member.hasTheme
    ? ["--theme", LEGACY_THEME_PATH, "--use-theme", "magpie-legacy"]
    : [];
  return [
    EVAL_NODE_PATH,
    PINNED_PI_BIN_PATH,
    ...extFlags,
    ...addendumFlags,
    ...themeFlags,
    ...COMMON_EVAL_FLAGS,
    "--model",
    SCHEDULE_MODEL,
    "--models",
    SCHEDULE_MODEL,
    "--session-dir",
    SESSION_DIR_PATH,
    "--mode",
    "json",
    "--print",
  ];
}

/**
 * Returns the exact expected ordered `(kind, path)` resources for `label`.
 *
 * @param label Incremental calibration probe label.
 * @returns Ordered template entries matching `childArgv` order.
 */
export function getExpectedOrderedResources(
  label: CalibrationProbeLabel,
): OrderedResourceTemplate[] {
  const member = PROBE_MEMBERSHIP[label];
  const items: OrderedResourceTemplate[] = member.extensions.map((path) => {
    return { kind: "extension" as const, path };
  });
  if (member.hasAddendum) {
    items.push({ kind: "system-prompt", path: LEGACY_SYSTEM_MD_PATH });
  }
  if (member.hasTheme) {
    items.push({ kind: "theme", path: LEGACY_THEME_PATH });
  }
  return items;
}

/** Resolves `calibrationLabel` and `arm` to the effective probe template label. */
function _resolveEffectiveProbeLabel(
  arm: Arm,
  calibrationLabel: CalibrationLabel,
): CalibrationProbeLabel {
  if (calibrationLabel !== "arm-final") {
    return calibrationLabel;
  }
  return arm === "bare-pi" ? "bare" : "addendum";
}

/**
 * Returns the exact allowlisted `wrapperArgv` templates for an arm and
 * calibration label (wrapper launch and/or direct calibration probe argv).
 *
 * @param options Target arm and calibration label.
 * @returns List of permitted exact `wrapperArgv` arrays.
 */
export function buildAllowedWrapperArgv(
  options: Readonly<{ arm: Arm; calibrationLabel: CalibrationLabel }>,
): ArgvToken[][] {
  const { arm, calibrationLabel } = options;
  if (calibrationLabel === "arm-final") {
    return [buildArmArgv(arm) as ArgvToken[]];
  }
  const direct = buildCalibrationChildArgv(calibrationLabel);
  if (arm === "bare-pi" && calibrationLabel === "bare") {
    return [buildArmArgv("bare-pi") as ArgvToken[], direct];
  }
  if (arm === "magpie-legacy" && calibrationLabel === "addendum") {
    return [buildArmArgv("magpie-legacy") as ArgvToken[], direct];
  }
  return [direct];
}

/** Checks element-by-element equality of two string arrays. */
function _arraysEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      return item === right[index];
    })
  );
}

const ORDERED_RESOURCE_ENTRY_SCHEMA = z.discriminatedUnion("kind", [
  z.strictObject({
    order: z.number().int().min(1).max(7),
    kind: z.literal("extension"),
    path: EXTENSION_PATH_SCHEMA,
    sha256: SHA256_SCHEMA,
  }),
  z.strictObject({
    order: z.number().int().min(1).max(7),
    kind: z.literal("system-prompt"),
    path: z.literal(LEGACY_SYSTEM_MD_PATH),
    sha256: SHA256_SCHEMA,
  }),
  z.strictObject({
    order: z.number().int().min(1).max(7),
    kind: z.literal("theme"),
    path: z.literal(LEGACY_THEME_PATH),
    sha256: SHA256_SCHEMA,
  }),
]);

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

/** Strict per-campaign source SHA-256 hashes (separate from immutable arm hashes). */
export const CAMPAIGN_SOURCE_HASHES_SCHEMA = z.strictObject({
  schedule: SHA256_SCHEMA,
  calibration: SHA256_SCHEMA,
  reducer: SHA256_SCHEMA,
  evidenceSchemas: SHA256_SCHEMA,
  reproductionTemplates: SHA256_SCHEMA,
  adapter: SHA256_SCHEMA,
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
  sourceHashes: CAMPAIGN_SOURCE_HASHES_SCHEMA.optional(),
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

const RESOURCE_BASE_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  arm: ARM_SCHEMA,
  configId: SHA256_SCHEMA,
  wrapperArgv: z.array(ARGV_TOKEN_SCHEMA).min(2).max(35),
  childArgv: z.array(ARGV_TOKEN_SCHEMA).min(19).max(35),
  controlledEnv: CONTROLLED_ENV_SCHEMA,
  orderedResources: z.array(ORDERED_RESOURCE_ENTRY_SCHEMA).max(7),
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
  calibrationLabel: CALIBRATION_LABEL_SCHEMA,
  signedCalibrationDeltas: z.strictObject({
    bytes: OBSERVED_SIGNED_INT_SCHEMA,
    serverTokens: OBSERVED_SIGNED_INT_SCHEMA,
  }),
});

type OrderedResourceEntry = z.infer<typeof ORDERED_RESOURCE_ENTRY_SCHEMA>;

/** Checks `orderedResources` matches exact order, kind, and path for `label`. */
function _matchesExpectedResources(
  actual: readonly OrderedResourceEntry[],
  label: CalibrationProbeLabel,
): boolean {
  const expected = getExpectedOrderedResources(label);
  return (
    actual.length === expected.length &&
    actual.every((entry, index) => {
      const target = expected[index];
      return (
        target !== undefined &&
        entry.order === index + 1 &&
        entry.kind === target.kind &&
        entry.path === target.path
      );
    })
  );
}

/** Enforces exact ordered `wrapperArgv`, `childArgv`, and `orderedResources`. */
function _validateResourceTemplates(
  resource: Readonly<z.infer<typeof RESOURCE_BASE_SCHEMA>>,
  ctx: z.RefinementCtx,
): void {
  const effectiveLabel = _resolveEffectiveProbeLabel(
    resource.arm,
    resource.calibrationLabel,
  );
  if (
    !_arraysEqual(resource.childArgv, buildCalibrationChildArgv(effectiveLabel))
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["childArgv"],
      message: "childArgv_template_mismatch",
    });
  }
  const allowedWrappers = buildAllowedWrapperArgv({
    arm: resource.arm,
    calibrationLabel: resource.calibrationLabel,
  });
  const matchesWrapper = allowedWrappers.some((template) => {
    return _arraysEqual(resource.wrapperArgv, template);
  });
  if (!matchesWrapper) {
    ctx.addIssue({
      code: "custom",
      path: ["wrapperArgv"],
      message: "wrapperArgv_template_mismatch",
    });
  }
  if (!_matchesExpectedResources(resource.orderedResources, effectiveLabel)) {
    ctx.addIssue({
      code: "custom",
      path: ["orderedResources"],
      message: "orderedResources_template_mismatch",
    });
  }
}

/** Strict version 1 `Resource` schema (elements of `resources.json`). */
export const RESOURCE_SCHEMA = RESOURCE_BASE_SCHEMA.superRefine(
  _validateResourceTemplates,
);

/** Strict schema for `resources.json` array. */
export const RESOURCES_LIST_SCHEMA = z.array(RESOURCE_SCHEMA).min(1).max(16);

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

/** Strict version 1 `Execution` telemetry schema. */
const OBSERVED_BOOL_SCHEMA = z.union([z.boolean(), UNKNOWN_OBSERVATION_SCHEMA]);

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

/** Enforces strict observed fields and paired taskBytes equality on valid rows. */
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

const FINITE_NUMBER_SCHEMA = z.number().finite();
const NULLABLE_FINITE_SCHEMA = z.union([FINITE_NUMBER_SCHEMA, z.null()]);
const INTERVAL_METRIC_SCHEMA = z.enum([
  "passRateDeltaPp",
  "wallMsDelta",
  "wallMsRelativePct",
  "requestedCallsDelta",
  "requestedCallsRelativePct",
  "outputTokensDelta",
  "outputTokensRelativePct",
]);

const INTERVAL_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  metric: INTERVAL_METRIC_SCHEMA,
  seed: z.literal(20261218),
  draws: z.literal(10000),
  usableDraws: NONNEG_INT_SCHEMA,
  contributingTasks: NONNEG_INT_SCHEMA,
  lower: FINITE_NUMBER_SCHEMA,
  upper: FINITE_NUMBER_SCHEMA,
});

const OMITTED_INTERVAL_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  metric: INTERVAL_METRIC_SCHEMA,
  contributingTasks: NONNEG_INT_SCHEMA,
  usableDraws: NONNEG_INT_SCHEMA,
  reason: z.enum(["insufficient_source_tasks", "no_usable_draws"]),
});

const PAIRED_METRIC_POINT_SCHEMA = z.strictObject({
  pairId: SLOT_SCHEMA.shape.pairId,
  task: SLOT_SCHEMA.shape.task,
  round: SLOT_SCHEMA.shape.round,
  a: FINITE_NUMBER_SCHEMA,
  b: FINITE_NUMBER_SCHEMA,
  deltaBMinusA: FINITE_NUMBER_SCHEMA,
  magnitude: FINITE_NUMBER_SCHEMA,
});

const EFFICIENCY_METRIC_SCHEMA = z.strictObject({
  available: z.boolean(),
  unit: z.enum(["ms", "calls", "tokens"]),
  meanA: NULLABLE_FINITE_SCHEMA,
  meanB: NULLABLE_FINITE_SCHEMA,
  meanDeltaBMinusA: NULLABLE_FINITE_SCHEMA,
  magnitude: NULLABLE_FINITE_SCHEMA,
  relativeChangePct: NULLABLE_FINITE_SCHEMA,
  pairs: z.array(PAIRED_METRIC_POINT_SCHEMA).max(11),
});

const ARM_TIER_COUNTS_SCHEMA = z.strictObject({
  arm: ARM_SCHEMA,
  timedPasses: NONNEG_INT_SCHEMA,
  attempts: NONNEG_INT_SCHEMA,
  passRatePp: NULLABLE_FINITE_SCHEMA,
  timeouts: NONNEG_INT_SCHEMA,
  successAfterTimeout: NONNEG_INT_SCHEMA,
  guardAborts: NONNEG_INT_SCHEMA,
  measuredFailures: NONNEG_INT_SCHEMA,
  coverageComplete: NONNEG_INT_SCHEMA,
});

const PAIR_OBSERVATION_SCHEMA = z.strictObject({
  pairId: SLOT_SCHEMA.shape.pairId,
  task: SLOT_SCHEMA.shape.task,
  digest: DIGEST_SCHEMA,
  round: SLOT_SCHEMA.shape.round,
  pairOrder: SLOT_SCHEMA.shape.pairOrder,
  attemptGroup: z.number().int().min(1).max(1000),
  aTimedPass: z.boolean(),
  bTimedPass: z.boolean(),
  aSuccessAfterTimeout: z.boolean(),
  bSuccessAfterTimeout: z.boolean(),
  aTimeout: z.boolean(),
  bTimeout: z.boolean(),
  aGuardAbort: z.boolean(),
  bGuardAbort: z.boolean(),
  jointSolve: z.boolean(),
  raw: z.strictObject({
    wallMs: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    requestedCalls: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    outputTokens: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    firstPromptTokens: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
  }),
});

const TIER_SUMMARY_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  expectedPairs: z.union([z.literal(8), z.literal(3)]),
  expectedAttemptsPerArm: z.union([z.literal(8), z.literal(3)]),
  validPairs: NONNEG_INT_SCHEMA,
  armA: ARM_TIER_COUNTS_SCHEMA,
  armB: ARM_TIER_COUNTS_SCHEMA,
  paired: z.strictObject({
    wins: NONNEG_INT_SCHEMA,
    losses: NONNEG_INT_SCHEMA,
    both: NONNEG_INT_SCHEMA,
    neither: NONNEG_INT_SCHEMA,
    deltaPp: NULLABLE_FINITE_SCHEMA,
  }),
  efficiency: z.strictObject({
    available: z.boolean(),
    jointCount: NONNEG_INT_SCHEMA,
    contributingTasks: NONNEG_INT_SCHEMA,
    wallMs: EFFICIENCY_METRIC_SCHEMA,
    requestedCalls: EFFICIENCY_METRIC_SCHEMA,
    outputTokens: EFFICIENCY_METRIC_SCHEMA,
  }),
  observations: z.array(PAIR_OBSERVATION_SCHEMA).max(8),
  intervals: z.array(INTERVAL_SCHEMA).max(7),
  omittedIntervals: z.array(OMITTED_INTERVAL_SCHEMA).max(7),
});

const MISSING_SLOT_SCHEMA = z.strictObject({
  pairId: SLOT_SCHEMA.shape.pairId,
  tier: SLOT_SCHEMA.shape.tier,
  task: SLOT_SCHEMA.shape.task,
  round: SLOT_SCHEMA.shape.round,
  arm: ARM_SCHEMA,
  order: SLOT_SCHEMA.shape.order,
  reason: REASON_CODE_SCHEMA,
});

const INVALID_GROUP_SCHEMA = z.strictObject({
  pairId: SLOT_SCHEMA.shape.pairId,
  tier: SLOT_SCHEMA.shape.tier,
  task: SLOT_SCHEMA.shape.task,
  round: SLOT_SCHEMA.shape.round,
  attemptGroup: z.number().int().min(1).max(1000),
  reasons: z.array(REASON_CODE_SCHEMA).min(1).max(16),
});

const PARTIAL_COUNTS_SCHEMA = z.strictObject({
  validPairs: NONNEG_INT_SCHEMA,
  expectedPairs: z.literal(11),
  innerValidPairs: NONNEG_INT_SCHEMA,
  innerExpectedPairs: z.literal(8),
  outerValidPairs: NONNEG_INT_SCHEMA,
  outerExpectedPairs: z.literal(3),
  validAttempts: NONNEG_INT_SCHEMA,
  invalidAttempts: NONNEG_INT_SCHEMA,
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
  status: z.enum(["ok", "incomplete", "fault"]).optional(),
  exitCode: z.union([z.literal(0), z.literal(1)]).optional(),
  missingSlots: z.array(MISSING_SLOT_SCHEMA).max(22).optional(),
  invalidGroups: z.array(INVALID_GROUP_SCHEMA).max(256).optional(),
  partialCounts: PARTIAL_COUNTS_SCHEMA.optional(),
  tiers: z
    .strictObject({
      inner: TIER_SUMMARY_SCHEMA,
      outer: TIER_SUMMARY_SCHEMA,
    })
    .optional(),
  descriptiveOnly: z.literal(true).optional(),
  scopeNotice: z
    .literal(
      "descriptive_local_subset_no_general_advantage_or_leaderboard_claim",
    )
    .optional(),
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
