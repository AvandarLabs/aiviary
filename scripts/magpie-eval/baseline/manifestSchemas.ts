import { z } from "zod";
import {
  BARE_PI_LOCKED_MODEL,
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  ADDONS_SOURCE_REPO,
  ADDONS_SOURCE_REV,
  CANONICAL_PACKAGE_DIR,
  CANONICAL_SESSION_DIR,
  LEGACY_SOURCE_SHA,
  MODEL_SPEC,
  PI_BIN_REL,
  PI_PACKAGE_NAME,
  PI_VERSION,
  SHA256_RE,
  SRI_RE,
  VCC_ENTRY_REL,
  VCC_PACKAGE_NAME,
  VCC_VERSION,
} from "./manifestConstants.ts";

const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const SRI_SCHEMA = z.string().regex(SRI_RE);
const ARM_SCHEMA = z.enum(["bare-pi", "magpie-legacy"]);
const HASH_MAP_SCHEMA = z.record(z.string().min(1), SHA256_SCHEMA);
const STRING_MAP_SCHEMA = z.record(z.string().min(1), z.string());

const SECTION_NAME_SCHEMA = z.enum([
  "preamble",
  "tools",
  "rules",
  "docs",
  "addendum",
  "cwd",
  "remaining",
]);

const SECTION_FINGERPRINT_SCHEMA = z.strictObject({
  name: SECTION_NAME_SCHEMA,
  sha256: SHA256_SCHEMA,
  bytes: z.number().int().nonnegative(),
});

const TOOL_FINGERPRINT_SCHEMA = z.strictObject({
  name: z.string().min(1),
  sha256: SHA256_SCHEMA,
  bytes: z.number().int().nonnegative(),
});

/** Strict schema for top-level chat-completion request parameters. */
export const REQUEST_FIELDS_SCHEMA = z.strictObject({
  model: z.literal(BARE_PI_LOCKED_MODEL.id),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
  store: z.literal(false),
  max_tokens: z.literal(32768),
});

/** Strict schema for a sealed wire golden fingerprint file. */
export const WIRE_GOLDEN_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  arm: ARM_SCHEMA,
  substitutions: z.strictObject({
    packageDir: z.literal(CANONICAL_PACKAGE_DIR),
    cwd: z.literal(EVAL_CWD),
  }),
  requestFields: REQUEST_FIELDS_SCHEMA,
  omittedFields: z.array(z.string().min(1)),
  systemRole: z.literal("system"),
  systemPrompt: z.strictObject({
    sha256: SHA256_SCHEMA,
    bytes: z.number().int().nonnegative(),
    sections: z.array(SECTION_FINGERPRINT_SCHEMA).min(1),
  }),
  tools: z.array(TOOL_FINGERPRINT_SCHEMA).min(1),
  userMessageRole: z.literal("user"),
});

const LOCK_DEP_RECORD_SCHEMA = z.strictObject({
  packageKey: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  peerSuffix: z.string(),
  integrity: SRI_SCHEMA,
  peerDependencies: STRING_MAP_SCHEMA,
  peerDependenciesMeta: z.record(
    z.string().min(1),
    z.strictObject({ optional: z.boolean().optional() }),
  ),
  dependencies: STRING_MAP_SCHEMA,
  optionalDependencies: STRING_MAP_SCHEMA,
  transitivePeerDependencies: z.array(z.string().min(1)),
  installedTreeSha256: SHA256_SCHEMA,
  installedFileCount: z.number().int().positive(),
  installedBytes: z.number().int().nonnegative(),
});

const EMPTY_SETS_SCHEMA = z.strictObject({
  skills: z.array(z.string()).max(0),
  promptTemplates: z.array(z.string()).max(0),
  mcp: z.array(z.string()).max(0),
  extraPlugins: z.array(z.string()).max(0),
  projectInstructions: z.array(z.string()).max(0),
  personalInstructions: z.array(z.string()).max(0),
});

/** Strict schema for the sterile Ollama provider configuration. */
export const PROVIDER_CONFIG_SCHEMA = z.strictObject({
  providers: z.strictObject({
    ollama: z.strictObject({
      baseUrl: z.literal("http://localhost:11434/v1"),
      api: z.literal("openai-completions"),
      apiKey: z.literal("ollama"),
      models: z
        .array(
          z.strictObject({
            id: z.literal(BARE_PI_LOCKED_MODEL.id),
            name: z.literal(BARE_PI_LOCKED_MODEL.id),
            input: z.tuple([z.literal("text")]),
            contextWindow: z.literal(131072),
            maxTokens: z.literal(32768),
            compat: z.strictObject({ maxTokensField: z.literal("max_tokens") }),
          }),
        )
        .length(1),
    }),
  }),
});

const COMMON_PARAMS_SCHEMA = z.strictObject({
  engine: z.strictObject({
    name: z.literal(PI_PACKAGE_NAME),
    version: z.literal(PI_VERSION),
    binRelPath: z.literal(PI_BIN_REL),
    resolvedWorkspaceRelPath: z.string().min(1),
  }),
  model: z.literal(MODEL_SPEC),
  evalNodePath: z.literal(EVAL_NODE_PATH),
  evalWorkspaceRoot: z.literal(EVAL_WORKSPACE_ROOT),
  evalHomeDir: z.literal(EVAL_HOME_DIR),
  evalCwd: z.literal(EVAL_CWD),
  evalPath: z.literal(EVAL_PATH),
  sessionDir: z.literal(CANONICAL_SESSION_DIR),
  commonFlags: z.array(z.string().min(1)),
  fixedFlags: z.tuple([
    z.literal("--model"),
    z.literal(MODEL_SPEC),
    z.literal("--models"),
    z.literal(MODEL_SPEC),
  ]),
  outputFlags: z.tuple([
    z.literal("--session-dir"),
    z.literal(CANONICAL_SESSION_DIR),
    z.literal("--mode"),
    z.literal("json"),
    z.literal("--print"),
  ]),
  providerConfig: PROVIDER_CONFIG_SCHEMA,
  settings: z.strictObject({ enableAnalytics: z.literal(false) }),
  requestDefaults: REQUEST_FIELDS_SCHEMA,
  requestOmissions: z.array(z.string().min(1)),
  emptySets: EMPTY_SETS_SCHEMA,
  sharedCoreClosure: HASH_MAP_SCHEMA,
  sharedCoreClosureSha256: SHA256_SCHEMA,
});

const GUARD_DEFAULTS_SCHEMA = z.strictObject({
  sourceRepo: z.literal(ADDONS_SOURCE_REPO),
  sourceRevision: z.literal(ADDONS_SOURCE_REV),
  readDirRedirect: z.strictObject({ entryLimit: z.literal(200) }),
  repetitionLoopAbort: z.strictObject({
    threshold: z.literal(3),
    window: z.literal(12),
    stopAfter: z.literal(3),
    textGuardEnabled: z.literal(true),
    textMinPeriod: z.literal(64),
    textRepeats: z.literal(3),
  }),
});

const VCC_DEFAULTS_SCHEMA = z.strictObject({
  overrideDefaultCompaction: z.literal(true),
  summarizeBranches: z.literal(true),
  smartKeepTail: z.literal(true),
  debug: z.literal(false),
  skipForProviders: z.array(z.string()).max(0),
  skipCustomTypes: z.array(z.string()).max(0),
  trackCommands: z.array(z.string()).max(0),
});

const ARM_MANIFEST_BASE_FIELDS = {
  schemaVersion: z.literal(1),
  arm: ARM_SCHEMA,
  id: SHA256_SCHEMA,
  commonId: SHA256_SCHEMA,
  common: COMMON_PARAMS_SCHEMA,
  wrapperArgv: z.array(z.string().min(1)),
  wrapperEnv: STRING_MAP_SCHEMA,
  childArgv: z.array(z.string().min(1)),
  controlledEnv: STRING_MAP_SCHEMA,
  orderedExtensions: z.array(z.string().min(1)),
  ownedInputs: HASH_MAP_SCHEMA,
  ownedInputsSha256: SHA256_SCHEMA,
  importers: z.array(z.string().min(1)).min(1),
  dependencyClosure: z.record(z.string().min(1), LOCK_DEP_RECORD_SCHEMA),
  dependencyClosureSha256: SHA256_SCHEMA,
  wireGoldenPath: z.string().min(1),
  wireGoldenSha256: SHA256_SCHEMA,
};

/** Strict schema for `evals/magpie/bare-pi.v1.json`. */
export const BARE_MANIFEST_SCHEMA = z.strictObject({
  ...ARM_MANIFEST_BASE_FIELDS,
  arm: z.literal("bare-pi"),
  orderedExtensions: z.array(z.string()).max(0),
});

/** Strict schema for `birds/magpie-legacy/baseline.v1.json`. */
export const LEGACY_MANIFEST_SCHEMA = z.strictObject({
  ...ARM_MANIFEST_BASE_FIELDS,
  arm: z.literal("magpie-legacy"),
  sourceSha: z.literal(LEGACY_SOURCE_SHA),
  birdPackage: z.strictObject({
    name: z.literal("@avandar/magpie-legacy"),
    version: z.string().min(1),
    bin: z.literal("src/main.ts"),
    homeDir: z.literal("~/.magpie-legacy"),
    envPrefix: z.literal("MAGPIE_LEGACY_"),
  }),
  appendSystemPrompt: z.literal(
    `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md`,
  ),
  themePath: z.literal(
    `${EVAL_HOME_DIR}/launch/agent/themes/magpie-legacy.json`,
  ),
  themeName: z.literal("magpie-legacy"),
  vcc: z.strictObject({
    packageName: z.literal(VCC_PACKAGE_NAME),
    version: z.literal(VCC_VERSION),
    entryRelPath: z.literal(VCC_ENTRY_REL),
    resolvedWorkspaceRelPath: z.string().min(1),
    treeSha256: SHA256_SCHEMA,
    files: HASH_MAP_SCHEMA,
    defaults: VCC_DEFAULTS_SCHEMA,
  }),
  guardDefaults: GUARD_DEFAULTS_SCHEMA,
  brandEnvSha256: SHA256_SCHEMA,
});

const COMPARISON_ARM_REF_SCHEMA = z.strictObject({
  manifestPath: z.string().min(1),
  goldenPath: z.string().min(1),
  id: SHA256_SCHEMA,
  wireGoldenSha256: SHA256_SCHEMA,
});

/** Strict schema for `evals/magpie/comparison.v1.json`. */
export const COMPARISON_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  commonId: SHA256_SCHEMA,
  common: COMMON_PARAMS_SCHEMA,
  arms: z.strictObject({
    "bare-pi": COMPARISON_ARM_REF_SCHEMA,
    "magpie-legacy": COMPARISON_ARM_REF_SCHEMA,
  }),
  initialParityCheck: z.strictObject({
    sourceSha: z.literal(LEGACY_SOURCE_SHA),
    status: z.literal("verified"),
    normalizedWireSha256: SHA256_SCHEMA,
    declaredDifferences: z.array(z.string().min(1)).min(1),
  }),
});

/** Strict schema for an outgoing OpenAI-compatible chat-completion request. */
export const WIRE_REQUEST_SCHEMA = z.strictObject({
  model: z.string().min(1),
  stream: z.boolean(),
  stream_options: z.strictObject({ include_usage: z.boolean() }),
  store: z.boolean(),
  max_tokens: z.number().int().positive(),
  messages: z
    .array(
      z.looseObject({
        role: z.string().min(1),
        content: z.unknown(),
      }),
    )
    .min(2),
  tools: z
    .array(
      z.strictObject({
        type: z.literal("function"),
        function: z.strictObject({
          name: z.string().min(1),
          description: z.string(),
          parameters: z.unknown(),
        }),
      }),
    )
    .min(1),
});

/** Name of a segmented system prompt section. */
export type PromptSectionName = z.infer<typeof SECTION_NAME_SCHEMA>;

/** Hash and byte-length fingerprint for a normalized prompt section. */
export type SectionFingerprint = z.infer<typeof SECTION_FINGERPRINT_SCHEMA>;

/** Hash and byte-length fingerprint for a serialized tool definition. */
export type ToolFingerprint = z.infer<typeof TOOL_FINGERPRINT_SCHEMA>;

/** Sealed wire golden schema (hashes and byte counts only). */
export type WireGolden = z.infer<typeof WIRE_GOLDEN_SCHEMA>;

/** Validated bare-pi (arm A) baseline manifest. */
export type BareManifest = z.infer<typeof BARE_MANIFEST_SCHEMA>;

/** Validated magpie-legacy (arm B) baseline manifest. */
export type LegacyManifest = z.infer<typeof LEGACY_MANIFEST_SCHEMA>;

/** Validated comparison manifest binding both arm IDs and common parameters. */
export type ComparisonManifest = z.infer<typeof COMPARISON_MANIFEST_SCHEMA>;

/** Common parameters shared across both arms. */
export type CommonParameters = z.infer<typeof COMMON_PARAMS_SCHEMA>;

/** Resolved lockfile + installed-tree dependency record. */
export type DependencyClosureRecord = z.infer<typeof LOCK_DEP_RECORD_SCHEMA>;

/** Parsed outgoing chat-completion wire request. */
export type ParsedWireRequest = z.infer<typeof WIRE_REQUEST_SCHEMA>;

/** Verified baseline identifiers returned by `verifyBaseline`. */
export type VerifiedBaseline = {
  bareId: string;
  legacyId: string;
  commonId: string;
};

/** Options for validating a chat-completion request against a wire golden. */
export type AssertWireOptions = {
  arm: Arm;
  request: unknown;
  packageDir?: string;
  cwd?: string;
  root?: string;
};

/** Options for extracting a normalized wire fingerprint from a request. */
export type ExtractWireFingerprintOptions = {
  arm: Arm;
  request: unknown;
  packageDir?: string;
  cwd?: string;
};

/** Options for generating all five baseline JSON artifacts. */
export type BuildBaselineArtifactsOptions = {
  root: string;
  bareGolden: Readonly<WireGolden>;
  legacyGolden: Readonly<WireGolden>;
  brandEnvValue: string;
  legacyVersion: string;
};
