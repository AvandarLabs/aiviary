import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  BARE_PI_LOCKED_MODEL,
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

const SAFE_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const FILE_HASH_BATCH_SIZE = 64;
const PKG_HASH_BATCH_SIZE = 8;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SRI_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const ISOLATED_CONFIG_DIR_RE = /\.pi-isolated-[0-9a-f]{32}/;
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;
const CANONICAL_SESSION_DIR = `${EVAL_HOME_DIR}/agent/sessions/--app--`;
const MODEL_SPEC = `${BARE_PI_LOCKED_MODEL.provider}/${BARE_PI_LOCKED_MODEL.id}`;
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const PI_VERSION = "1.8.0";
const PI_BIN_REL = "dist/bundle/cli.js";
const VCC_PACKAGE_NAME = "@sting8k/pi-vcc";
const VCC_VERSION = "0.13.1";
const VCC_ENTRY_REL = "index.ts";
const ADDONS_SOURCE_REPO = "alisorcorp/pi-small-model-addons";
const ADDONS_SOURCE_REV = "e251d0bb5b650b30b395b61cd8de901533b3944a";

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

/** Expected request keys intentionally omitted from chat completion payloads. */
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

const EXPECTED_REQUEST_FIELDS = {
  model: BARE_PI_LOCKED_MODEL.id,
  stream: true,
  stream_options: { include_usage: true },
  store: false,
  max_tokens: 32768,
} as const;

const EXPECTED_PROVIDER_CONFIG = {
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

const EXPECTED_SETTINGS = { enableAnalytics: false } as const;

const EXPECTED_EMPTY_SETS = {
  skills: [] as string[],
  promptTemplates: [] as string[],
  mcp: [] as string[],
  extraPlugins: [] as string[],
  projectInstructions: [] as string[],
  personalInstructions: [] as string[],
} as const;

const EXPECTED_GUARD_DEFAULTS = {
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

const EXPECTED_VCC_DEFAULTS = {
  overrideDefaultCompaction: true,
  summarizeBranches: true,
  smartKeepTail: true,
  debug: false,
  skipForProviders: [] as string[],
  skipCustomTypes: [] as string[],
  trackCommands: [] as string[],
} as const;

const SECTION_TAG_RE = /<(tools|rules|docs|addendum|cwd)>\n[\s\S]*?\n<\/\1>/g;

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

const REQUEST_FIELDS_SCHEMA = z.strictObject({
  model: z.literal(BARE_PI_LOCKED_MODEL.id),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
  store: z.literal(false),
  max_tokens: z.literal(32768),
});

const WIRE_GOLDEN_SCHEMA = z.strictObject({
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

const PROVIDER_CONFIG_SCHEMA = z.strictObject({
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

const BARE_MANIFEST_SCHEMA = z.strictObject({
  ...ARM_MANIFEST_BASE_FIELDS,
  arm: z.literal("bare-pi"),
  orderedExtensions: z.array(z.string()).max(0),
});

const LEGACY_MANIFEST_SCHEMA = z.strictObject({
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

const COMPARISON_MANIFEST_SCHEMA = z.strictObject({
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

const LOCKFILE_SCHEMA = z.looseObject({
  lockfileVersion: z.string().min(1),
  importers: z.record(
    z.string().min(1),
    z.looseObject({
      dependencies: z
        .record(z.string(), z.looseObject({ version: z.string() }))
        .optional(),
      optionalDependencies: z
        .record(z.string(), z.looseObject({ version: z.string() }))
        .optional(),
    }),
  ),
  packages: z.record(
    z.string().min(1),
    z.looseObject({
      resolution: z.looseObject({ integrity: z.string().optional() }),
      peerDependencies: z.record(z.string(), z.string()).optional(),
      peerDependenciesMeta: z
        .record(
          z.string(),
          z.strictObject({ optional: z.boolean().optional() }),
        )
        .optional(),
    }),
  ),
  snapshots: z.record(
    z.string().min(1),
    z.looseObject({
      dependencies: z.record(z.string(), z.string()).optional(),
      optionalDependencies: z.record(z.string(), z.string()).optional(),
      transitivePeerDependencies: z.array(z.string()).optional(),
    }),
  ),
});

const WIRE_REQUEST_SCHEMA = z.strictObject({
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

type ParsedLockfile = z.infer<typeof LOCKFILE_SCHEMA>;

type InstalledDirDigest = {
  files: Record<string, string>;
  treeSha256: string;
  fileCount: number;
  totalBytes: number;
};

type ResolvedRuntimePaths = {
  realRoot: string;
  nodeModulesRoot: string;
  piDir: string;
  piBinRel: string;
  vccDir: string;
  vccEntryRel: string;
};

type BuildArmBodyOptions = {
  arm: Arm;
  common: Readonly<CommonParameters>;
  commonId: string;
  ownedInputs: Readonly<Record<string, string>>;
  closure: Readonly<Record<string, DependencyClosureRecord>>;
  wireGoldenSha256: string;
  runtime: Readonly<ResolvedRuntimePaths>;
};

/** Compares two strings by UTF-16 code units for deterministic sorting. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Converts an unknown value into canonical key-sorted JSON. */
function _sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(_sortJsonValue);
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => {
        return entryValue !== undefined;
      })
      .sort(([left], [right]) => {
        return _compareCodeUnits(left, right);
      })
      .map(([key, entryValue]) => {
        return [key, _sortJsonValue(entryValue)] as const;
      });
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Serializes a JSON-compatible value with recursively sorted object keys and
 * no whitespace for deterministic SHA-256 hashing.
 *
 * @param value Value to canonicalize.
 * @returns Deterministic JSON string.
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(_sortJsonValue(value));
}

/**
 * Computes the lowercase hexadecimal SHA-256 digest of a UTF-8 string or bytes.
 *
 * @param input Input bytes or string.
 * @returns 64-character hex digest.
 */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Returns true when `candidate` lies strictly inside `root`. */
function _isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/** Returns true when `candidate` equals `root` or lies strictly inside it. */
function _isWithinOrEqual(root: string, candidate: string): boolean {
  return candidate === root || _isStrictlyWithin(root, candidate);
}

/** Converts a relative path under `root` to POSIX `/` separators. */
function _toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`Path escapes workspace root: ${rel}`);
  }
  return rel.split(sep).join("/");
}

/** Reads a verified non-symlink regular file without reopening its path. */
async function _readRegularFileNoFollow(
  filePath: string,
  expectedStats: Stats,
  label: string,
): Promise<Buffer> {
  const handle = await open(filePath, SAFE_OPEN_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== expectedStats.dev ||
      fdStats.ino !== expectedStats.ino
    ) {
      throw new Error(`${label} changed or is not a regular file.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Reads a verified regular file strictly inside `realRoot` synchronously. */
function _readRegularFileSyncSafe(filePath: string, label: string): Buffer {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = realpathSync(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return readFileSync(filePath);
}

/** Executes async mapper over items in sequential fixed-size batches. */
async function _mapInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const batches: T[][] = [];
  items.forEach((item, index) => {
    const bucket = Math.floor(index / batchSize);
    const existing = batches[bucket];
    if (existing === undefined) {
      batches.push([item]);
    } else {
      existing.push(item);
    }
  });
  return batches.reduce<Promise<R[]>>(async (accPromise, batch) => {
    const acc = await accPromise;
    const chunk = await Promise.all(batch.map(mapper));
    return [...acc, ...chunk];
  }, Promise.resolve([]));
}

type CollectRegularFilesOptions = {
  rootDir: string;
  currentDir: string;
  skipTopLevel?: ReadonlySet<string>;
  shouldSkip?: (relPosix: string, isDir: boolean) => boolean;
};

type CollectDirEntryOptions = CollectRegularFilesOptions & {
  entryName: string;
  isSymlink: boolean;
  isDir: boolean;
  isFile: boolean;
};

/** Handles one directory entry while collecting regular files recursively. */
async function _collectDirEntry(
  options: Readonly<CollectDirEntryOptions>,
): Promise<string[]> {
  const { rootDir, currentDir, entryName, skipTopLevel, shouldSkip } = options;
  const fullPath = join(currentDir, entryName);
  const relPosix = _toPosixRelative(rootDir, fullPath);
  if (currentDir === rootDir && skipTopLevel?.has(entryName)) {
    return [];
  }
  if (options.isSymlink) {
    throw new Error(`Baseline refuses symlinked entry: ${relPosix}`);
  }
  if (shouldSkip?.(relPosix, options.isDir) === true) {
    return [];
  }
  if (options.isDir) {
    return _collectRegularFiles({
      rootDir,
      currentDir: fullPath,
      skipTopLevel,
      shouldSkip,
    });
  }
  if (options.isFile) {
    return [relPosix];
  }
  throw new Error(`Baseline refuses non-regular entry: ${relPosix}`);
}

/** Recursively collects regular file paths under `currentDir`, refusing symlinks. */
async function _collectRegularFiles(
  options: Readonly<CollectRegularFilesOptions>,
): Promise<string[]> {
  const entries = await readdir(options.currentDir, { withFileTypes: true });
  const sorted = [...entries].sort((left, right) => {
    return _compareCodeUnits(left.name, right.name);
  });
  const nested = await Promise.all(
    sorted.map((entry) => {
      return _collectDirEntry({
        ...options,
        entryName: entry.name,
        isSymlink: entry.isSymbolicLink(),
        isDir: entry.isDirectory(),
        isFile: entry.isFile(),
      });
    }),
  );
  return nested.flat();
}

/** Hashes a list of relative regular files under `baseDir` safely. */
async function _hashRelativeFiles(
  baseDir: string,
  relPaths: readonly string[],
  labelPrefix: string,
): Promise<{ files: Record<string, string>; totalBytes: number }> {
  const sorted = [...relPaths].sort(_compareCodeUnits);
  const hashed = await _mapInBatches(
    sorted,
    FILE_HASH_BATCH_SIZE,
    async (relPosix) => {
      const fullPath = join(baseDir, ...relPosix.split("/"));
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`${labelPrefix} must be a regular file: ${relPosix}`);
      }
      const bytes = await _readRegularFileNoFollow(
        fullPath,
        stats,
        `${labelPrefix} ${relPosix}`,
      );
      return {
        relPosix,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
      };
    },
  );
  const totalBytes = hashed.reduce((sum, item) => {
    return sum + item.byteLength;
  }, 0);
  const files = Object.fromEntries(
    hashed.map((item) => {
      return [item.relPosix, item.sha256] as const;
    }),
  );
  return { files, totalBytes };
}

/** Computes a sorted digest map for an installed package directory (no `node_modules`). */
async function _hashInstalledPackageDir(
  pkgDir: string,
  cache: Map<string, Promise<InstalledDirDigest>>,
): Promise<InstalledDirDigest> {
  const cached = cache.get(pkgDir);
  if (cached !== undefined) {
    return cached;
  }
  const pending = (async (): Promise<InstalledDirDigest> => {
    const relPaths = await _collectRegularFiles({
      rootDir: pkgDir,
      currentDir: pkgDir,
      skipTopLevel: new Set(["node_modules"]),
    });
    const { files, totalBytes } = await _hashRelativeFiles(
      pkgDir,
      relPaths,
      "Installed package entry",
    );
    const orderedPairs = Object.entries(files).sort(([left], [right]) => {
      return _compareCodeUnits(left, right);
    });
    return {
      files,
      treeSha256: sha256Hex(JSON.stringify(orderedPairs)),
      fileCount: orderedPairs.length,
      totalBytes,
    };
  })();
  cache.set(pkgDir, pending);
  return pending;
}

/** Asserts `dirPath` is a non-symlink regular directory with no symlinked ancestors. */
async function _assertCanonicalDirectory(
  dirPath: string,
  label: string,
): Promise<void> {
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
}

/** Collects and hashes shared `packages/core` runtime files (excluding tests/docs). */
async function _hashSharedCoreClosure(
  realRoot: string,
): Promise<Record<string, string>> {
  const coreRoot = join(realRoot, "packages", "core");
  await _assertCanonicalDirectory(coreRoot, "packages/core");
  const relFiles = await _collectRegularFiles({
    rootDir: coreRoot,
    currentDir: coreRoot,
    skipTopLevel: new Set([
      "node_modules",
      "tsconfig.json",
      "vitest.config.ts",
    ]),
    shouldSkip: (relPosix, isDir) => {
      if (isDir) {
        return false;
      }
      return relPosix.endsWith(".test.ts") || relPosix.endsWith(".md");
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `packages/core/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(realRoot, prefixed, "Core file");
  return files;
}

/** Collects and hashes arm A (`bare-pi`) owned runtime wrapper files. */
async function _hashBareOwnedInputs(
  realRoot: string,
): Promise<Record<string, string>> {
  const bareRoot = join(realRoot, "scripts", "magpie-eval", "barePi");
  await _assertCanonicalDirectory(bareRoot, "scripts/magpie-eval/barePi");
  const relFiles = await _collectRegularFiles({
    rootDir: bareRoot,
    currentDir: bareRoot,
    shouldSkip: (relPosix, isDir) => {
      if (isDir) {
        return false;
      }
      return relPosix.endsWith(".test.ts") || relPosix.endsWith(".md");
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `scripts/magpie-eval/barePi/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(
    realRoot,
    prefixed,
    "bare-pi file",
  );
  return files;
}

/** Collects and hashes arm B (`magpie-legacy`) owned runtime files (excluding manifest/tests/docs). */
async function _hashLegacyOwnedInputs(
  realRoot: string,
): Promise<Record<string, string>> {
  const legacyRoot = join(realRoot, "birds", "magpie-legacy");
  await _assertCanonicalDirectory(legacyRoot, "birds/magpie-legacy");
  const relFiles = await _collectRegularFiles({
    rootDir: legacyRoot,
    currentDir: legacyRoot,
    skipTopLevel: new Set([
      "node_modules",
      "baseline.v1.json",
      "tsconfig.json",
      "vitest.config.ts",
    ]),
    shouldSkip: (relPosix, isDir) => {
      if (isDir) {
        return false;
      }
      if (relPosix.endsWith(".test.ts")) {
        return true;
      }
      return relPosix.endsWith(".md") && relPosix !== "SYSTEM.md";
    },
  });
  const prefixed = relFiles.map((relPosix) => {
    return `birds/magpie-legacy/${relPosix}`;
  });
  const { files } = await _hashRelativeFiles(
    realRoot,
    prefixed,
    "magpie-legacy file",
  );
  return files;
}

type ResolveInstalledPackageOptions = {
  realRoot: string;
  nodeModulesRoot: string;
  fromDir: string;
  packageName: string;
};

/** Walks up from `fromDir` (bounded by `realRoot`) to resolve an installed package dir. */
async function _resolveInstalledPackageDir(
  options: Readonly<ResolveInstalledPackageOptions>,
): Promise<string> {
  const { realRoot, nodeModulesRoot, fromDir, packageName } = options;
  if (!_isWithinOrEqual(realRoot, fromDir)) {
    throw new Error(
      `Missing installed package ${packageName} inside workspace.`,
    );
  }
  const candidate = join(fromDir, "node_modules", ...packageName.split("/"));
  try {
    const resolvedDir = await realpath(candidate);
    if (!_isStrictlyWithin(nodeModulesRoot, resolvedDir)) {
      throw new Error(
        `Installed package ${packageName} resolves outside node_modules.`,
      );
    }
    return resolvedDir;
  } catch (error: unknown) {
    const code = (error as { code?: unknown })?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw error;
    }
    const parent = dirname(fromDir);
    if (parent === fromDir || !_isWithinOrEqual(realRoot, parent)) {
      throw new Error(
        `Missing installed package ${packageName} inside workspace.`,
      );
    }
    return _resolveInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: parent,
      packageName,
    });
  }
}

/** Splits a pnpm snapshot key into package key, name, version, and peer suffix. */
function _parseSnapshotKey(snapshotKey: string): {
  packageKey: string;
  name: string;
  version: string;
  peerSuffix: string;
} {
  const parenIndex = snapshotKey.indexOf("(");
  const packageKey =
    parenIndex === -1 ? snapshotKey : snapshotKey.slice(0, parenIndex);
  const peerSuffix = parenIndex === -1 ? "" : snapshotKey.slice(parenIndex);
  const atIndex = packageKey.lastIndexOf("@");
  if (atIndex <= 0) {
    throw new Error(`Malformed pnpm snapshot key: ${snapshotKey}`);
  }
  return {
    packageKey,
    name: packageKey.slice(0, atIndex),
    version: packageKey.slice(atIndex + 1),
    peerSuffix,
  };
}

/** Returns a new string map with sorted keys. */
function _sortRecord<T>(
  record: Readonly<Record<string, T>>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => {
      return _compareCodeUnits(left, right);
    }),
  );
}

/** Parses and validates `pnpm-lock.yaml` from `realRoot`. */
async function _loadLockfile(realRoot: string): Promise<ParsedLockfile> {
  const lockPath = join(realRoot, "pnpm-lock.yaml");
  const stats = await lstat(lockPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("pnpm-lock.yaml must be a regular file.");
  }
  const raw = (
    await _readRegularFileNoFollow(lockPath, stats, "pnpm-lock.yaml")
  ).toString("utf8");
  const parsed = LOCKFILE_SCHEMA.safeParse(parseYaml(raw));
  if (!parsed.success) {
    throw new Error("pnpm-lock.yaml failed schema validation.");
  }
  return parsed.data;
}

/** Extracts sorted non-link dependency edges from a lockfile snapshot. */
function _snapshotEdges(
  snapshot: Readonly<ParsedLockfile["snapshots"][string]>,
): Array<[string, string]> {
  return [
    ...Object.entries(snapshot.dependencies ?? {}),
    ...Object.entries(snapshot.optionalDependencies ?? {}),
  ]
    .filter(([, version]) => {
      return !version.startsWith("link:");
    })
    .sort(([left], [right]) => {
      return _compareCodeUnits(left, right);
    });
}

type WalkSnapshotOptions = {
  lockfile: Readonly<ParsedLockfile>;
  realRoot: string;
  nodeModulesRoot: string;
  snapshotKey: string;
  installedDir: string;
  visited: Map<string, string>;
};

/** Recursively resolves every transitive snapshot key to its installed directory. */
async function _walkSnapshotClosure(
  options: Readonly<WalkSnapshotOptions>,
): Promise<void> {
  const { lockfile, realRoot, nodeModulesRoot, snapshotKey, installedDir } =
    options;
  const prior = options.visited.get(snapshotKey);
  if (prior !== undefined) {
    if (prior !== installedDir) {
      throw new Error(
        `Inconsistent installed paths for snapshot ${snapshotKey}.`,
      );
    }
    return;
  }
  options.visited.set(snapshotKey, installedDir);
  const snapshot = lockfile.snapshots[snapshotKey];
  if (snapshot === undefined) {
    throw new Error(`Lockfile snapshot missing for ${snapshotKey}.`);
  }
  await _snapshotEdges(snapshot).reduce(async (previous, [depName, depVer]) => {
    await previous;
    const depDir = await _resolveInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: installedDir,
      packageName: depName,
    });
    await _walkSnapshotClosure({
      ...options,
      snapshotKey: `${depName}@${depVer}`,
      installedDir: depDir,
    });
  }, Promise.resolve());
}

type ClosureWalkRootOptions = {
  lockfile: Readonly<ParsedLockfile>;
  realRoot: string;
  nodeModulesRoot: string;
  importers: readonly string[];
};

/** Walks direct and transitive dependencies for one or more lockfile importers. */
async function _collectImporterSnapshots(
  options: Readonly<ClosureWalkRootOptions>,
): Promise<Map<string, string>> {
  const { lockfile, realRoot, nodeModulesRoot, importers } = options;
  const visited = new Map<string, string>();
  const roots = importers.flatMap((importer) => {
    const entry = lockfile.importers[importer];
    if (entry === undefined) {
      throw new Error(`Missing lockfile importer: ${importer}`);
    }
    const deps = [
      ...Object.entries(entry.dependencies ?? {}),
      ...Object.entries(entry.optionalDependencies ?? {}),
    ].filter(([, info]) => {
      return !info.version.startsWith("link:");
    });
    return deps.map(([depName, info]) => {
      return { importer, depName, version: info.version };
    });
  });
  await roots.reduce(async (previous, rootEdge) => {
    await previous;
    const depDir = await _resolveInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: join(realRoot, ...rootEdge.importer.split("/")),
      packageName: rootEdge.depName,
    });
    await _walkSnapshotClosure({
      lockfile,
      realRoot,
      nodeModulesRoot,
      snapshotKey: `${rootEdge.depName}@${rootEdge.version}`,
      installedDir: depDir,
      visited,
    });
  }, Promise.resolve());
  return visited;
}

type BuildClosureRecordOptions = {
  lockfile: Readonly<ParsedLockfile>;
  snapshotKey: string;
  installedDir: string;
  dirCache: Map<string, Promise<InstalledDirDigest>>;
};

/** Builds a single lockfile + installed-tree dependency record. */
async function _buildClosureRecord(
  options: Readonly<BuildClosureRecordOptions>,
): Promise<[string, DependencyClosureRecord]> {
  const { lockfile, snapshotKey, installedDir, dirCache } = options;
  const meta = _parseSnapshotKey(snapshotKey);
  const pkgEntry = lockfile.packages[meta.packageKey];
  const integrity = pkgEntry?.resolution.integrity;
  if (pkgEntry === undefined || integrity === undefined) {
    throw new Error(`Missing lockfile SRI for ${meta.packageKey}.`);
  }
  const snap = lockfile.snapshots[snapshotKey] ?? {};
  const digest = await _hashInstalledPackageDir(installedDir, dirCache);
  return [
    snapshotKey,
    {
      packageKey: meta.packageKey,
      name: meta.name,
      version: meta.version,
      peerSuffix: meta.peerSuffix,
      integrity,
      peerDependencies: _sortRecord(pkgEntry.peerDependencies ?? {}),
      peerDependenciesMeta: _sortRecord(pkgEntry.peerDependenciesMeta ?? {}),
      dependencies: _sortRecord(snap.dependencies ?? {}),
      optionalDependencies: _sortRecord(snap.optionalDependencies ?? {}),
      transitivePeerDependencies: [
        ...(snap.transitivePeerDependencies ?? []),
      ].sort(_compareCodeUnits),
      installedTreeSha256: digest.treeSha256,
      installedFileCount: digest.fileCount,
      installedBytes: digest.totalBytes,
    },
  ];
}

type BuildDependencyClosureOptions = ClosureWalkRootOptions & {
  dirCache: Map<string, Promise<InstalledDirDigest>>;
};

/** Builds the sorted lockfile + installed-tree dependency closure for `importers`. */
async function _buildDependencyClosure(
  options: Readonly<BuildDependencyClosureOptions>,
): Promise<Record<string, DependencyClosureRecord>> {
  const visited = await _collectImporterSnapshots(options);
  const keys = [...visited.keys()].sort(_compareCodeUnits);
  const records = await _mapInBatches(
    keys,
    PKG_HASH_BATCH_SIZE,
    async (snapshotKey) => {
      const installedDir = visited.get(snapshotKey);
      if (installedDir === undefined) {
        throw new Error(`Missing resolved directory for ${snapshotKey}.`);
      }
      return _buildClosureRecord({
        lockfile: options.lockfile,
        snapshotKey,
        installedDir,
        dirCache: options.dirCache,
      });
    },
  );
  return Object.fromEntries(records);
}

/** Verifies `import.meta.resolve("@sting8k/pi-vcc")` in `magpie-legacy` matches pinned `index.ts`. */
async function _verifyVccImportMetaResolve(
  realRoot: string,
  expectedEntryRealPath: string,
): Promise<void> {
  const legacyDir = join(realRoot, "birds", "magpie-legacy");
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `process.stdout.write(import.meta.resolve(${JSON.stringify(VCC_PACKAGE_NAME)}))`,
    ],
    { cwd: legacyDir, env: { PATH: "" }, timeout: 15_000 },
  );
  if (!stdout.startsWith("file://")) {
    throw new Error(
      "import.meta.resolve for @sting8k/pi-vcc did not return file URL.",
    );
  }
  const resolvedPath = await realpath(fileURLToPath(stdout));
  if (resolvedPath !== expectedEntryRealPath) {
    throw new Error(
      "@sting8k/pi-vcc import.meta.resolve does not resolve to pinned index.ts.",
    );
  }
}

/** Resolves canonical workspace-relative paths for pi CLI and VCC entry. */
async function _resolveRuntimePaths(
  realRoot: string,
): Promise<ResolvedRuntimePaths> {
  const nodeModulesRoot = await realpath(join(realRoot, "node_modules"));
  if (!_isStrictlyWithin(realRoot, nodeModulesRoot)) {
    throw new Error("Workspace node_modules resolves outside root.");
  }
  const piDir = await _resolveInstalledPackageDir({
    realRoot,
    nodeModulesRoot,
    fromDir: join(realRoot, "packages", "core"),
    packageName: PI_PACKAGE_NAME,
  });
  const vccDir = await _resolveInstalledPackageDir({
    realRoot,
    nodeModulesRoot,
    fromDir: join(realRoot, "birds", "magpie-legacy"),
    packageName: VCC_PACKAGE_NAME,
  });
  const piBinReal = await realpath(join(piDir, ...PI_BIN_REL.split("/")));
  const vccEntryReal = await realpath(join(vccDir, VCC_ENTRY_REL));
  await _verifyVccImportMetaResolve(realRoot, vccEntryReal);
  return {
    realRoot,
    nodeModulesRoot,
    piDir,
    piBinRel: _toPosixRelative(realRoot, piBinReal),
    vccDir,
    vccEntryRel: _toPosixRelative(realRoot, vccEntryReal),
  };
}

/** Constructs the deterministic sterile child environment for an arm. */
function _buildExpectedControlledEnv(
  arm: Arm,
  brandEnvValue?: { brand: string; version: string },
): Record<string, string> {
  const launchRoot = `${EVAL_HOME_DIR}/launch`;
  const base: Record<string, string> = {
    HOME: `${launchRoot}/home`,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    PATH: EVAL_PATH,
    PI_CODING_AGENT_DIR: `${launchRoot}/agent`,
    PI_OFFLINE: "1",
    PI_PACKAGE_DIR: CANONICAL_PACKAGE_DIR,
    PI_SKIP_VERSION_CHECK: "1",
    TEMP: `${launchRoot}/tmp`,
    TERM: "dumb",
    TMP: `${launchRoot}/tmp`,
    TMPDIR: `${launchRoot}/tmp`,
    TZ: "UTC",
    USERPROFILE: `${launchRoot}/home`,
    XDG_CACHE_HOME: `${launchRoot}/xdg/cache`,
    XDG_CONFIG_HOME: `${launchRoot}/xdg/config`,
    XDG_DATA_HOME: `${launchRoot}/xdg/data`,
    XDG_STATE_HOME: `${launchRoot}/xdg/state`,
  };
  if (arm === "bare-pi" || brandEnvValue === undefined) {
    return base;
  }
  return _sortRecord({
    ...base,
    AIVIARY_BIRD_VERSION: brandEnvValue.version,
    AIVIARY_BRAND: brandEnvValue.brand,
  });
}

/** Returns the exact ordered container extension paths for `magpie-legacy`. */
function _buildExpectedLegacyExtensions(vccEntryRel: string): string[] {
  return [
    `${EVAL_WORKSPACE_ROOT}/packages/core/extensions/branding.ts`,
    `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/extensions/magpieModelLock.ts`,
    `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/read-dir-redirect.ts`,
    `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/repetition-loop-abort.ts`,
    `${EVAL_WORKSPACE_ROOT}/${vccEntryRel}`,
  ];
}

/** Builds the canonical common parameters object shared by both arms. */
function _buildCommonParameters(
  piBinRel: string,
  sharedCoreClosure: Readonly<Record<string, string>>,
): CommonParameters {
  const sortedCore = _sortRecord(sharedCoreClosure);
  return {
    engine: {
      name: PI_PACKAGE_NAME,
      version: PI_VERSION,
      binRelPath: PI_BIN_REL,
      resolvedWorkspaceRelPath: piBinRel,
    },
    model: MODEL_SPEC,
    evalNodePath: EVAL_NODE_PATH,
    evalWorkspaceRoot: EVAL_WORKSPACE_ROOT,
    evalHomeDir: EVAL_HOME_DIR,
    evalCwd: EVAL_CWD,
    evalPath: EVAL_PATH,
    sessionDir: CANONICAL_SESSION_DIR,
    commonFlags: [...COMMON_EVAL_FLAGS],
    fixedFlags: ["--model", MODEL_SPEC, "--models", MODEL_SPEC],
    outputFlags: [
      "--session-dir",
      CANONICAL_SESSION_DIR,
      "--mode",
      "json",
      "--print",
    ],
    providerConfig: PROVIDER_CONFIG_SCHEMA.parse(EXPECTED_PROVIDER_CONFIG),
    settings: { ...EXPECTED_SETTINGS },
    requestDefaults: REQUEST_FIELDS_SCHEMA.parse(EXPECTED_REQUEST_FIELDS),
    requestOmissions: [...OMITTED_REQUEST_FIELDS],
    emptySets: structuredClone(EXPECTED_EMPTY_SETS),
    sharedCoreClosure: sortedCore,
    sharedCoreClosureSha256: sha256Hex(canonicalizeJson(sortedCore)),
  };
}

/** Builds the expected arm child argv array for container execution. */
function _buildExpectedChildArgv(
  common: Readonly<CommonParameters>,
  extensions: readonly string[],
  isLegacy: boolean,
): string[] {
  const piBin = `${EVAL_WORKSPACE_ROOT}/${common.engine.resolvedWorkspaceRelPath}`;
  const prefix = isLegacy
    ? [
        ...extensions.flatMap((extPath) => {
          return ["--extension", extPath];
        }),
        "--append-system-prompt",
        `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md`,
        "--theme",
        `${EVAL_HOME_DIR}/launch/agent/themes/magpie-legacy.json`,
        "--use-theme",
        "magpie-legacy",
      ]
    : [];
  return [
    EVAL_NODE_PATH,
    piBin,
    ...prefix,
    ...common.commonFlags,
    ...common.fixedFlags,
    ...common.outputFlags,
  ];
}

/** Constructs the common body fields of an arm manifest (without `id`). */
function _buildSharedArmFields(
  options: Readonly<BuildArmBodyOptions>,
): Omit<BareManifest, "id" | "arm" | "orderedExtensions"> {
  const {
    arm,
    common,
    commonId,
    ownedInputs,
    closure,
    wireGoldenSha256,
    runtime,
  } = options;
  const sortedOwned = _sortRecord(ownedInputs);
  const sortedClosure = _sortRecord(closure);
  const isLegacy = arm === "magpie-legacy";
  const extensions = isLegacy
    ? _buildExpectedLegacyExtensions(runtime.vccEntryRel)
    : [];
  return {
    schemaVersion: 1,
    commonId,
    common: structuredClone(common),
    wrapperArgv: buildArmArgv(arm),
    wrapperEnv: _sortRecord(buildSterileArmEnv({ arm })),
    childArgv: _buildExpectedChildArgv(common, extensions, isLegacy),
    controlledEnv: _buildExpectedControlledEnv("bare-pi"),
    ownedInputs: sortedOwned,
    ownedInputsSha256: sha256Hex(canonicalizeJson(sortedOwned)),
    importers: isLegacy
      ? ["birds/magpie-legacy", "packages/core"]
      : ["packages/core"],
    dependencyClosure: sortedClosure,
    dependencyClosureSha256: sha256Hex(canonicalizeJson(sortedClosure)),
    wireGoldenPath: `evals/magpie/goldens/${arm}.v1.json`,
    wireGoldenSha256,
  };
}

/** Splits raw system prompt text into ordered tagged and untagged blocks. */
function _splitSystemPromptParts(
  rawSystem: string,
): Array<{ name: PromptSectionName; text: string }> {
  const matches = [...rawSystem.matchAll(SECTION_TAG_RE)];
  const parts: Array<{ name: PromptSectionName; text: string }> = [];
  let cursor = 0;
  let seenTools = false;
  matches.forEach((match) => {
    const start = match.index ?? 0;
    const gap = rawSystem.slice(cursor, start).trim();
    if (gap.length > 0) {
      parts.push({ name: seenTools ? "remaining" : "preamble", text: gap });
    }
    const tag = match[1] as PromptSectionName;
    if (tag === "tools") {
      seenTools = true;
    }
    parts.push({ name: tag, text: match[0] });
    cursor = start + match[0].length;
  });
  const tail = rawSystem.slice(cursor).trim();
  if (tail.length > 0) {
    parts.push({ name: seenTools ? "remaining" : "preamble", text: tail });
  }
  return parts;
}

/** Normalizes declared `packageDir` (in `<docs>`) and `cwd` (in `<cwd>`) lines. */
function _normalizePromptPart(
  part: Readonly<{ name: PromptSectionName; text: string }>,
  packageDir: string,
  cwd: string,
): { name: PromptSectionName; text: string } {
  if (part.name === "docs" && packageDir !== CANONICAL_PACKAGE_DIR) {
    const updated = part.text
      .replace(
        `- Main documentation: ${packageDir}/README.md`,
        `- Main documentation: ${CANONICAL_PACKAGE_DIR}/README.md`,
      )
      .replace(
        `- Additional docs: ${packageDir}/docs`,
        `- Additional docs: ${CANONICAL_PACKAGE_DIR}/docs`,
      )
      .replace(
        `- Examples: ${packageDir}/examples`,
        `- Examples: ${CANONICAL_PACKAGE_DIR}/examples`,
      );
    return { name: part.name, text: updated };
  }
  if (part.name === "cwd" && cwd !== EVAL_CWD) {
    const expected = `<cwd>\n${cwd}\n</cwd>`;
    return {
      name: part.name,
      text: part.text === expected ? `<cwd>\n${EVAL_CWD}\n</cwd>` : part.text,
    };
  }
  return { name: part.name, text: part.text };
}

/**
 * Splits a system prompt into ordered semantic sections, normalizing only the
 * declared `packageDir` doc lines and `<cwd>` line to canonical container paths.
 */
function _segmentAndNormalizeSystemPrompt(
  rawSystem: string,
  packageDir: string,
  cwd: string,
): { normalizedFull: string; sections: SectionFingerprint[] } {
  if (ISOLATED_CONFIG_DIR_RE.test(rawSystem)) {
    throw new Error(
      "System prompt leaked generated isolated config directory.",
    );
  }
  const normalizedParts = _splitSystemPromptParts(rawSystem).map((part) => {
    return _normalizePromptPart(part, packageDir, cwd);
  });
  const normalizedFull = normalizedParts
    .map((part) => {
      return part.text;
    })
    .join("\n\n");
  if (
    packageDir !== CANONICAL_PACKAGE_DIR &&
    normalizedFull.includes(packageDir)
  ) {
    throw new Error(
      "System prompt contains unnormalized packageDir outside <docs>.",
    );
  }
  if (cwd !== EVAL_CWD && normalizedFull.includes(cwd)) {
    throw new Error("System prompt contains unnormalized cwd outside <cwd>.");
  }
  const sections = normalizedParts.map((part) => {
    return {
      name: part.name,
      sha256: sha256Hex(part.text),
      bytes: Buffer.byteLength(part.text, "utf8"),
    };
  });
  return { normalizedFull, sections };
}

type ParsedWireRequest = z.infer<typeof WIRE_REQUEST_SCHEMA>;

/** Parses and validates top-level request keys and message roles for `arm`. */
function _parseWireRequest(
  arm: Arm,
  request: unknown,
): { body: ParsedWireRequest; systemContent: string } {
  const parsed = WIRE_REQUEST_SCHEMA.safeParse(request);
  if (!parsed.success) {
    throw new Error(`Wire request for ${arm} failed strict schema validation.`);
  }
  const rawRecord = request as Record<string, unknown>;
  const forbidden = OMITTED_REQUEST_FIELDS.find((field) => {
    return Object.prototype.hasOwnProperty.call(rawRecord, field);
  });
  if (forbidden !== undefined) {
    throw new Error(`Wire request for ${arm} included field ${forbidden}.`);
  }
  const body = parsed.data;
  const first = body.messages[0];
  if (first?.role !== "system" || typeof first.content !== "string") {
    throw new Error(`Wire request for ${arm} must start with system text.`);
  }
  const hasExtraSystem = body.messages.slice(1).some((msg) => {
    return msg.role === "system" || msg.role === "developer";
  });
  if (hasExtraSystem) {
    throw new Error(`Wire request for ${arm} has extra system message.`);
  }
  if (body.messages[1]?.role !== "user") {
    throw new Error(`Wire request for ${arm} must place user message second.`);
  }
  return { body, systemContent: first.content };
}

/**
 * Extracts a normalized, content-free wire fingerprint (hashes and byte counts
 * only) from an OpenAI-compatible chat-completion request body.
 *
 * @param options Arm, raw request payload, and declared path substitutions.
 * @returns Validated `WireGolden` fingerprint object.
 */
export function extractWireFingerprint(
  options: Readonly<ExtractWireFingerprintOptions>,
): WireGolden {
  const {
    arm,
    request,
    packageDir = CANONICAL_PACKAGE_DIR,
    cwd = EVAL_CWD,
  } = options;
  const { body, systemContent } = _parseWireRequest(arm, request);
  const { normalizedFull, sections } = _segmentAndNormalizeSystemPrompt(
    systemContent,
    packageDir,
    cwd,
  );
  const tools = body.tools.map((tool) => {
    const serialized = canonicalizeJson(tool);
    return {
      name: tool.function.name,
      sha256: sha256Hex(serialized),
      bytes: Buffer.byteLength(serialized, "utf8"),
    };
  });
  return WIRE_GOLDEN_SCHEMA.parse({
    schemaVersion: 1,
    arm,
    substitutions: { packageDir: CANONICAL_PACKAGE_DIR, cwd: EVAL_CWD },
    requestFields: {
      model: body.model,
      stream: body.stream,
      stream_options: body.stream_options,
      store: body.store,
      max_tokens: body.max_tokens,
    },
    omittedFields: [...OMITTED_REQUEST_FIELDS],
    systemRole: "system",
    systemPrompt: {
      sha256: sha256Hex(normalizedFull),
      bytes: Buffer.byteLength(normalizedFull, "utf8"),
      sections,
    },
    tools,
    userMessageRole: "user",
  });
}

/** Loads and validates a committed wire golden synchronously without following symlinks. */
function _loadWireGoldenSync(root: string, arm: Arm): WireGolden {
  const realRoot = realpathSync(root);
  const goldenPath = join(
    realRoot,
    "evals",
    "magpie",
    "goldens",
    `${arm}.v1.json`,
  );
  const raw = _readRegularFileSyncSafe(
    goldenPath,
    `Wire golden ${arm}`,
  ).toString("utf8");
  const parsed = WIRE_GOLDEN_SCHEMA.safeParse(JSON.parse(raw));
  if (!parsed.success || parsed.data.arm !== arm) {
    throw new Error(`Wire golden for ${arm} failed schema validation.`);
  }
  return parsed.data;
}

/** Compares actual vs golden prompt section and tool fingerprints in exact order. */
function _assertMatchingFingerprints(
  arm: Arm,
  actual: Readonly<WireGolden>,
  expected: Readonly<WireGolden>,
): void {
  if (
    canonicalizeJson(actual.requestFields) !==
    canonicalizeJson(expected.requestFields)
  ) {
    throw new Error(`Wire request parameters drifted for ${arm}.`);
  }
  if (
    actual.systemPrompt.sha256 !== expected.systemPrompt.sha256 ||
    actual.systemPrompt.bytes !== expected.systemPrompt.bytes
  ) {
    throw new Error(
      `Wire system prompt drifted for ${arm} (expected ${expected.systemPrompt.sha256}, got ${actual.systemPrompt.sha256}).`,
    );
  }
  if (
    canonicalizeJson(actual.systemPrompt.sections) !==
    canonicalizeJson(expected.systemPrompt.sections)
  ) {
    throw new Error(`Wire system prompt sections drifted for ${arm}.`);
  }
  if (canonicalizeJson(actual.tools) !== canonicalizeJson(expected.tools)) {
    throw new Error(`Wire tool definitions or order drifted for ${arm}.`);
  }
}

/**
 * Validates an outgoing chat-completion request against the committed wire
 * golden for `arm`, rejecting any schema, parameter, prompt, or tool drift.
 *
 * @param options Arm, request payload, and optional declared path substitutions.
 */
export function assertWire(options: Readonly<AssertWireOptions>): void {
  const {
    arm,
    request,
    packageDir = CANONICAL_PACKAGE_DIR,
    cwd = EVAL_CWD,
    root = DEFAULT_REPO_ROOT,
  } = options;
  if (arm !== "bare-pi" && arm !== "magpie-legacy") {
    throw new Error(`Unsupported arm for wire assertion: ${String(arm)}`);
  }
  const golden = _loadWireGoldenSync(root, arm);
  const actual = extractWireFingerprint({ arm, request, packageDir, cwd });
  _assertMatchingFingerprints(arm, actual, golden);
}

/** Reads and parses a JSON file safely without following symlinks. */
async function _readJsonWithSchema<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const raw = (await _readRegularFileNoFollow(filePath, stats, label)).toString(
    "utf8",
  );
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`${label} failed schema validation.`);
  }
  return parsed.data;
}

/** Reads `version` from `birds/magpie-legacy/package.json`. */
async function _readLegacyPackageVersion(realRoot: string): Promise<string> {
  const pkgPath = join(realRoot, "birds", "magpie-legacy", "package.json");
  const parsed = await _readJsonWithSchema(
    pkgPath,
    z.looseObject({ version: z.string().min(1) }),
    "magpie-legacy package.json",
  );
  return parsed.version;
}

/** Asserts two canonicalized values are identical, throwing with `message` otherwise. */
function _assertCanonicalEqual(
  actual: unknown,
  expected: unknown,
  message: string,
): void {
  if (canonicalizeJson(actual) !== canonicalizeJson(expected)) {
    throw new Error(message);
  }
}

type AssembleLegacyOptions = BuildArmBodyOptions & {
  brandEnvValue: string;
  legacyVersion: string;
  vccDigest: Readonly<InstalledDirDigest>;
};

/** Assembles and validates the sealed `magpie-legacy` manifest with its ID. */
function _assembleLegacyManifest(
  options: Readonly<AssembleLegacyOptions>,
): LegacyManifest {
  const { runtime, brandEnvValue, legacyVersion, vccDigest } = options;
  const legacyBody = {
    ..._buildSharedArmFields(options),
    arm: "magpie-legacy" as const,
    orderedExtensions: _buildExpectedLegacyExtensions(runtime.vccEntryRel),
    controlledEnv: _buildExpectedControlledEnv("magpie-legacy", {
      brand: brandEnvValue,
      version: legacyVersion,
    }),
    sourceSha: LEGACY_SOURCE_SHA,
    birdPackage: {
      name: "@avandar/magpie-legacy" as const,
      version: legacyVersion,
      bin: "src/main.ts" as const,
      homeDir: "~/.magpie-legacy" as const,
      envPrefix: "MAGPIE_LEGACY_" as const,
    },
    appendSystemPrompt:
      `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md` as const,
    themePath:
      `${EVAL_HOME_DIR}/launch/agent/themes/magpie-legacy.json` as const,
    themeName: "magpie-legacy" as const,
    vcc: {
      packageName: VCC_PACKAGE_NAME,
      version: VCC_VERSION,
      entryRelPath: VCC_ENTRY_REL,
      resolvedWorkspaceRelPath: runtime.vccEntryRel,
      treeSha256: vccDigest.treeSha256,
      files: vccDigest.files,
      defaults: structuredClone(EXPECTED_VCC_DEFAULTS),
    },
    guardDefaults: structuredClone(EXPECTED_GUARD_DEFAULTS),
    brandEnvSha256: sha256Hex(brandEnvValue),
  };
  return LEGACY_MANIFEST_SCHEMA.parse({
    ...legacyBody,
    id: sha256Hex(canonicalizeJson(legacyBody)),
  });
}

type AssembleComparisonOptions = {
  common: Readonly<CommonParameters>;
  commonId: string;
  bareId: string;
  legacyId: string;
  bareGoldenSha: string;
  legacyGoldenSha: string;
};

/** Assembles and validates `comparison.v1.json` binding both arms and common params. */
function _assembleComparisonManifest(
  options: Readonly<AssembleComparisonOptions>,
): ComparisonManifest {
  return COMPARISON_MANIFEST_SCHEMA.parse({
    schemaVersion: 1,
    commonId: options.commonId,
    common: options.common,
    arms: {
      "bare-pi": {
        manifestPath: "evals/magpie/bare-pi.v1.json",
        goldenPath: "evals/magpie/goldens/bare-pi.v1.json",
        id: options.bareId,
        wireGoldenSha256: options.bareGoldenSha,
      },
      "magpie-legacy": {
        manifestPath: "birds/magpie-legacy/baseline.v1.json",
        goldenPath: "evals/magpie/goldens/magpie-legacy.v1.json",
        id: options.legacyId,
        wireGoldenSha256: options.legacyGoldenSha,
      },
    },
    initialParityCheck: {
      sourceSha: LEGACY_SOURCE_SHA,
      status: "verified",
      normalizedWireSha256: options.legacyGoldenSha,
      declaredDifferences: [
        "bird command identity (magpie vs magpie-legacy)",
        "bird home (~/.magpie vs ~/.magpie-legacy) and env prefix (MAGPIE_ vs MAGPIE_LEGACY_)",
        "AIVIARY_BRAND displayName, tagline, banner, and workingMessage",
        "generated theme filename and --use-theme value",
        "package directory path under birds/",
      ],
    },
  });
}

/** Loads workspace source inputs and resolved dependency closures for both arms. */
async function _collectWorkspaceBaselineData(realRoot: string): Promise<{
  runtime: ResolvedRuntimePaths;
  sharedCore: Record<string, string>;
  bareOwned: Record<string, string>;
  legacyOwned: Record<string, string>;
  bareClosure: Record<string, DependencyClosureRecord>;
  legacyClosure: Record<string, DependencyClosureRecord>;
  vccDigest: InstalledDirDigest;
}> {
  const [lockfile, runtime, sharedCore, bareOwned, legacyOwned] =
    await Promise.all([
      _loadLockfile(realRoot),
      _resolveRuntimePaths(realRoot),
      _hashSharedCoreClosure(realRoot),
      _hashBareOwnedInputs(realRoot),
      _hashLegacyOwnedInputs(realRoot),
    ]);
  const dirCache = new Map<string, Promise<InstalledDirDigest>>();
  const [bareClosure, legacyClosure, vccDigest] = await Promise.all([
    _buildDependencyClosure({
      lockfile,
      realRoot,
      nodeModulesRoot: runtime.nodeModulesRoot,
      importers: ["packages/core"],
      dirCache,
    }),
    _buildDependencyClosure({
      lockfile,
      realRoot,
      nodeModulesRoot: runtime.nodeModulesRoot,
      importers: ["birds/magpie-legacy", "packages/core"],
      dirCache,
    }),
    _hashInstalledPackageDir(runtime.vccDir, dirCache),
  ]);
  return {
    runtime,
    sharedCore,
    bareOwned,
    legacyOwned,
    bareClosure,
    legacyClosure,
    vccDigest,
  };
}

/** Assembles and validates the sealed `bare-pi` manifest with its ID. */
function _assembleBareManifest(
  options: Readonly<BuildArmBodyOptions>,
): BareManifest {
  const bareBody = {
    ..._buildSharedArmFields(options),
    arm: "bare-pi" as const,
    orderedExtensions: [] as string[],
  };
  return BARE_MANIFEST_SCHEMA.parse({
    ...bareBody,
    id: sha256Hex(canonicalizeJson(bareBody)),
  });
}

/**
 * Computes all five baseline artifact payloads from `root` and real-CLI wire
 * goldens. Does not write files; callers persist explicitly during freeze/review.
 *
 * @param options Root path, captured wire goldens, legacy brand JSON, and version.
 * @returns Deterministically populated bare, legacy, and comparison manifests.
 */
export async function buildBaselineManifests(
  options: Readonly<BuildBaselineArtifactsOptions>,
): Promise<{
  bare: BareManifest;
  legacy: LegacyManifest;
  comparison: ComparisonManifest;
}> {
  const realRoot = await realpath(options.root);
  const data = await _collectWorkspaceBaselineData(realRoot);
  const common = _buildCommonParameters(data.runtime.piBinRel, data.sharedCore);
  const commonId = sha256Hex(canonicalizeJson(common));
  const bareGoldenSha = sha256Hex(canonicalizeJson(options.bareGolden));
  const legacyGoldenSha = sha256Hex(canonicalizeJson(options.legacyGolden));
  const bare = _assembleBareManifest({
    arm: "bare-pi",
    common,
    commonId,
    ownedInputs: data.bareOwned,
    closure: data.bareClosure,
    wireGoldenSha256: bareGoldenSha,
    runtime: data.runtime,
  });
  const legacy = _assembleLegacyManifest({
    arm: "magpie-legacy",
    common,
    commonId,
    ownedInputs: data.legacyOwned,
    closure: data.legacyClosure,
    wireGoldenSha256: legacyGoldenSha,
    runtime: data.runtime,
    brandEnvValue: options.brandEnvValue,
    legacyVersion: options.legacyVersion,
    vccDigest: data.vccDigest,
  });
  const comparison = _assembleComparisonManifest({
    common,
    commonId,
    bareId: bare.id,
    legacyId: legacy.id,
    bareGoldenSha,
    legacyGoldenSha,
  });
  return { bare, legacy, comparison };
}

type StoredBaselineFiles = {
  bareStored: BareManifest;
  legacyStored: LegacyManifest;
  comparisonStored: ComparisonManifest;
  bareGolden: WireGolden;
  legacyGolden: WireGolden;
  legacyVersion: string;
};

/** Loads both committed wire golden files from `realRoot`. */
async function _loadStoredWireGoldens(
  realRoot: string,
): Promise<{ bareGolden: WireGolden; legacyGolden: WireGolden }> {
  const goldensDir = join(realRoot, "evals", "magpie", "goldens");
  const [bareGolden, legacyGolden] = await Promise.all([
    _readJsonWithSchema(
      join(goldensDir, "bare-pi.v1.json"),
      WIRE_GOLDEN_SCHEMA,
      "goldens/bare-pi.v1.json",
    ),
    _readJsonWithSchema(
      join(goldensDir, "magpie-legacy.v1.json"),
      WIRE_GOLDEN_SCHEMA,
      "goldens/magpie-legacy.v1.json",
    ),
  ]);
  return { bareGolden, legacyGolden };
}

/** Loads all committed baseline manifests and goldens from `realRoot`. */
async function _loadStoredBaselineFiles(
  realRoot: string,
): Promise<StoredBaselineFiles> {
  const [bareStored, legacyStored, comparisonStored, goldens, legacyVersion] =
    await Promise.all([
      _readJsonWithSchema(
        join(realRoot, "evals", "magpie", "bare-pi.v1.json"),
        BARE_MANIFEST_SCHEMA,
        "bare-pi.v1.json",
      ),
      _readJsonWithSchema(
        join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
        LEGACY_MANIFEST_SCHEMA,
        "birds/magpie-legacy/baseline.v1.json",
      ),
      _readJsonWithSchema(
        join(realRoot, "evals", "magpie", "comparison.v1.json"),
        COMPARISON_MANIFEST_SCHEMA,
        "comparison.v1.json",
      ),
      _loadStoredWireGoldens(realRoot),
      _readLegacyPackageVersion(realRoot),
    ]);
  return {
    bareStored,
    legacyStored,
    comparisonStored,
    ...goldens,
    legacyVersion,
  };
}

/**
 * Verifies every sealed baseline manifest, wire golden hash, owned input,
 * shared core runtime file, lockfile SRI/peer closure, actual installed package
 * bytes, and `@sting8k/pi-vcc` `import.meta.resolve` entry under `root`.
 *
 * @param root Repository or staged workspace root directory.
 * @returns Verified SHA-256 identifiers for both arms and common parameters.
 */
export async function verifyBaseline(root: string): Promise<VerifiedBaseline> {
  const realRoot = await realpath(root);
  const stored = await _loadStoredBaselineFiles(realRoot);
  const storedBrand = stored.legacyStored.controlledEnv["AIVIARY_BRAND"] ?? "";
  if (sha256Hex(storedBrand) !== stored.legacyStored.brandEnvSha256) {
    throw new Error(
      "magpie-legacy controlledEnv AIVIARY_BRAND digest mismatch.",
    );
  }
  const recomputed = await buildBaselineManifests({
    root: realRoot,
    bareGolden: stored.bareGolden,
    legacyGolden: stored.legacyGolden,
    brandEnvValue: storedBrand,
    legacyVersion: stored.legacyVersion,
  });
  _assertCanonicalEqual(
    stored.bareStored,
    recomputed.bare,
    "bare-pi.v1.json drifted from current workspace inputs or contract.",
  );
  _assertCanonicalEqual(
    stored.legacyStored,
    recomputed.legacy,
    "birds/magpie-legacy/baseline.v1.json drifted from frozen inputs or contract.",
  );
  _assertCanonicalEqual(
    stored.comparisonStored,
    recomputed.comparison,
    "comparison.v1.json drifted from arm IDs or common parameters.",
  );
  return {
    bareId: recomputed.bare.id,
    legacyId: recomputed.legacy.id,
    commonId: recomputed.comparison.commonId,
  };
}
