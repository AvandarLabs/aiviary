import { z } from "zod";
import {
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";

/** Current evidence persistence schema version. */
export const EVIDENCE_SCHEMA_VERSION = 1 as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^run-[a-z0-9]{4,32}$/;
const SEMVER_RE = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[a-z0-9.]{1,24})?$/;
const UTC_ISO_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/;
const LOGICAL_PATH_RE = /^\$(INPUTS|SCRATCH|CAMPAIGN)(\/[A-Za-z0-9._-]+){0,8}$/;
const MAX_COUNT = 1_000_000_000;

/** Deterministic launch root directory inside the eval container. */
export const LAUNCH_ROOT = `${EVAL_HOME_DIR}/launch` as const;

/** Deterministic pi session directory path inside the eval container. */
export const SESSION_DIR_PATH =
  `${EVAL_HOME_DIR}/agent/sessions/--app--` as const;

/** Container path to the bare-pi launcher wrapper script. */
export const BARE_WRAPPER_PATH =
  `${EVAL_WORKSPACE_ROOT}/scripts/magpie-eval/barePi/main.ts` as const;

/** Container path to the magpie-legacy launcher wrapper script. */
export const LEGACY_WRAPPER_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/src/main.ts` as const;

/** Container path to the shared branding extension. */
export const BRANDING_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/packages/core/extensions/branding.ts` as const;

/** Container path to the magpie-legacy model-lock extension. */
export const MODEL_LOCK_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/extensions/magpieModelLock.ts` as const;

/** Container path to the vendored read-dir-redirect extension. */
export const READ_DIR_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/read-dir-redirect.ts` as const;

/** Container path to the vendored repetition-loop-abort extension. */
export const LOOP_ABORT_EXT_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/repetition-loop-abort.ts` as const;

/** Container path to the magpie-legacy system prompt addendum. */
export const LEGACY_SYSTEM_MD_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md` as const;

/** Container path to the staged magpie-legacy theme JSON file. */
export const LEGACY_THEME_PATH =
  `${LAUNCH_ROOT}/agent/themes/magpie-legacy.json` as const;

/** Exact pinned container path to `@earendil-works/pi-coding-agent` CLI. */
export const PINNED_PI_BIN_PATH =
  `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/@earendil-works+pi-coding-agent@1.8.0_@smithy+signature-v4@5.7.5_google-auth-library@10.9.1_ws@8.22.1_zod@4.1.12/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js` as const;

/** Exact pinned container path to `@sting8k/pi-vcc` extension entry. */
export const PINNED_VCC_ENTRY_PATH =
  `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/@sting8k+pi-vcc@0.13.1_@earendil-works+pi-coding-agent@1.8.0_@smithy+signature-v4@5.7.5_850e2922d308d572401124a642acd544/node_modules/@sting8k/pi-vcc/index.ts` as const;

/** Ordered allowlist of extension paths permitted in eval launches. */
export const ALLOWED_EXTENSION_PATHS = [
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

/** Ordered calibration probe labels for the incremental harness sequence. */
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

/** Lowercase 64-hex SHA-256 string schema. */
export const SHA256_SCHEMA = z.string().regex(SHA256_RE);

/** `sha256:<64-hex>` digest string schema. */
export const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

/** 40-hex Git commit SHA schema. */
export const GIT_SHA_SCHEMA = z.string().regex(GIT_SHA_RE);

/** Bounded semantic version string schema. */
export const SEMVER_SCHEMA = z.string().regex(SEMVER_RE);

/** Strict UTC ISO-8601 timestamp string schema. */
export const UTC_ISO_SCHEMA = z.string().regex(UTC_ISO_RE);

/** Bounded non-negative integer schema. */
export const NONNEG_INT_SCHEMA = z.number().int().min(0).max(MAX_COUNT);

/** Bounded signed integer schema. */
export const SIGNED_INT_SCHEMA = z
  .number()
  .int()
  .min(-MAX_COUNT)
  .max(MAX_COUNT);

/** Enumerated run identifier schema (lowercase prefixed token, no secrets). */
export const RUN_ID_SCHEMA = z.string().regex(RUN_ID_RE);

/** Strict closed-enum deterministic container path schema (no wildcards). */
export const CONTAINER_PATH_SCHEMA = z.enum(ALLOWED_CONTAINER_PATHS);

/** Strict logical replay path schema (`$INPUTS`, `$SCRATCH`, `$CAMPAIGN`). */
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
