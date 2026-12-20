import { z } from "zod";
import { EVAL_PATH } from "../barePi/barePi.ts";
import { OMITTED_REQUEST_FIELDS } from "../baseline/baseline.ts";
import { ARM_SCHEMA } from "../schedule/schedule.ts";
import {
  ALLOWED_EXTENSION_PATHS,
  EVIDENCE_SCHEMA_VERSION,
  LAUNCH_ROOT,
  LEGACY_SYSTEM_MD_PATH,
  LEGACY_THEME_PATH,
  NONNEG_INT_SCHEMA,
  OBSERVED_INT_SCHEMA,
  OBSERVED_SIGNED_INT_SCHEMA,
  SEMVER_SCHEMA,
  SHA256_SCHEMA,
} from "./baseSchemas.ts";
import {
  ARGV_TOKEN_SCHEMA,
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  CALIBRATION_LABEL_SCHEMA,
  getEffectiveProbeLabel,
  getExpectedOrderedResources,
} from "./resourceTemplates.ts";
import type { CalibrationProbeLabel } from "./resourceTemplates.ts";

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
const EXTENSION_PATH_SCHEMA = z.enum(ALLOWED_EXTENSION_PATHS);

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

/** Checks `orderedResources` matches order, kind, and path for `label`. */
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

/** Enforces exact ordered `wrapperArgv`, `childArgv`, and resources. */
function _validateResourceTemplates(
  resource: Readonly<z.infer<typeof RESOURCE_BASE_SCHEMA>>,
  ctx: z.RefinementCtx,
): void {
  const effectiveLabel = getEffectiveProbeLabel(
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

/** Validated `Resource` record. */
export type Resource = z.infer<typeof RESOURCE_SCHEMA>;
