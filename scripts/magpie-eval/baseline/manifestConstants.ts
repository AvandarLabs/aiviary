import { BARE_PI_LOCKED_MODEL, EVAL_HOME_DIR } from "../barePi/barePi.ts";

/** Regular expression matching a 64-character lowercase hex SHA-256 digest. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Regular expression matching a SHA-512 Subresource Integrity string. */
export const SRI_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;

/** Regex detecting leaked generated isolated config directories. */
export const ISOLATED_CONFIG_DIR_RE = /\.pi-isolated-[0-9a-f]{32}/;

/** Canonical container path for the staged pi package directory. */
export const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

/** Canonical container path for the evaluation session directory. */
export const CANONICAL_SESSION_DIR = `${EVAL_HOME_DIR}/agent/sessions/--app--`;

/** Locked provider/model identifier string bound into both arms. */
export const MODEL_SPEC = `${BARE_PI_LOCKED_MODEL.provider}/${BARE_PI_LOCKED_MODEL.id}`;

/** Pinned pi coding agent npm package name. */
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/** Pinned pi coding agent version. */
export const PI_VERSION = "1.8.0";

/** Relative path to the pi CLI entrypoint within its package directory. */
export const PI_BIN_REL = "dist/bundle/cli.js";

/** Pinned VCC extension npm package name. */
export const VCC_PACKAGE_NAME = "@sting8k/pi-vcc";

/** Pinned VCC extension version. */
export const VCC_VERSION = "0.13.1";

/** Relative path to the VCC extension entrypoint within its package. */
export const VCC_ENTRY_REL = "index.ts";

/** Upstream source repository for vendored small-model guard addons. */
export const ADDONS_SOURCE_REPO = "alisorcorp/pi-small-model-addons";

/** Pinned upstream commit revision for vendored guard addons. */
export const ADDONS_SOURCE_REV = "e251d0bb5b650b30b395b61cd8de901533b3944a";

/** Commit SHA of verified isolated M1 Magpie from which legacy was copied. */
export const LEGACY_SOURCE_SHA =
  "6d53a52441eaafd565f6f7297b23d3a5fb84f06d" as const;

/** Fixed discovery-disabling flags shared by both evaluation arms. */
export const COMMON_EVAL_FLAGS = [
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
] as const;

/** Request keys intentionally omitted from chat completion payloads. */
export const OMITTED_REQUEST_FIELDS = [
  "frequency_penalty",
  "logit_bias",
  "max_completion_tokens",
  "n",
  "presence_penalty",
  "reasoning",
  "reasoning_effort",
  "response_format",
  "seed",
  "stop",
  "temperature",
  "thinking",
  "tool_choice",
  "top_k",
  "top_p",
] as const;

/** Canonical chat-completion request defaults enforced across both arms. */
export const EXPECTED_REQUEST_FIELDS = {
  model: BARE_PI_LOCKED_MODEL.id,
  stream: true,
  stream_options: { include_usage: true },
  store: false,
  max_tokens: 32768,
} as const;

/** Canonical sterile Ollama provider configuration shared by both arms. */
export const EXPECTED_PROVIDER_CONFIG = {
  providers: {
    ollama: {
      baseUrl: "http://localhost:11434/v1",
      api: "openai-completions",
      apiKey: "ollama",
      models: [
        {
          id: BARE_PI_LOCKED_MODEL.id,
          name: BARE_PI_LOCKED_MODEL.id,
          input: ["text"],
          contextWindow: 131072,
          maxTokens: 32768,
          compat: { maxTokensField: "max_tokens" },
        },
      ],
    },
  },
} as const;

/** Canonical pi settings shared by both evaluation arms. */
export const EXPECTED_SETTINGS = { enableAnalytics: false } as const;

/** Canonical empty discovery sets enforced on both evaluation arms. */
export const EXPECTED_EMPTY_SETS: {
  skills: string[];
  promptTemplates: string[];
  mcp: string[];
  extraPlugins: string[];
  projectInstructions: string[];
  personalInstructions: string[];
} = {
  skills: [],
  promptTemplates: [],
  mcp: [],
  extraPlugins: [],
  projectInstructions: [],
  personalInstructions: [],
};

/** Canonical vendored guard defaults pinned for `magpie-legacy`. */
export const EXPECTED_GUARD_DEFAULTS = {
  sourceRepo: ADDONS_SOURCE_REPO,
  sourceRevision: ADDONS_SOURCE_REV,
  readDirRedirect: { entryLimit: 200 },
  repetitionLoopAbort: {
    threshold: 3,
    window: 12,
    stopAfter: 3,
    textGuardEnabled: true,
    textMinPeriod: 64,
    textRepeats: 3,
  },
} as const;

/** Canonical VCC compaction defaults pinned for `magpie-legacy`. */
export const EXPECTED_VCC_DEFAULTS: {
  overrideDefaultCompaction: true;
  summarizeBranches: true;
  smartKeepTail: true;
  debug: false;
  skipForProviders: string[];
  skipCustomTypes: string[];
  trackCommands: string[];
} = {
  overrideDefaultCompaction: true,
  summarizeBranches: true,
  smartKeepTail: true,
  debug: false,
  skipForProviders: [],
  skipCustomTypes: [],
  trackCommands: [],
};
