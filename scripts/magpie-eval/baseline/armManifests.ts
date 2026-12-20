import {
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex, sortRecord } from "./canonicalJson.ts";
import type { ResolvedRuntimePaths } from "./dependencyClosure.ts";
import type { InstalledDirDigest } from "./hashTree.ts";
import {
  CANONICAL_PACKAGE_DIR,
  CANONICAL_SESSION_DIR,
  COMMON_EVAL_FLAGS,
  EXPECTED_EMPTY_SETS,
  EXPECTED_GUARD_DEFAULTS,
  EXPECTED_PROVIDER_CONFIG,
  EXPECTED_REQUEST_FIELDS,
  EXPECTED_SETTINGS,
  EXPECTED_VCC_DEFAULTS,
  LEGACY_SOURCE_SHA,
  MODEL_SPEC,
  OMITTED_REQUEST_FIELDS,
  PI_BIN_REL,
  PI_PACKAGE_NAME,
  PI_VERSION,
  VCC_ENTRY_REL,
  VCC_PACKAGE_NAME,
  VCC_VERSION,
} from "./manifestConstants.ts";
import {
  BARE_MANIFEST_SCHEMA,
  COMPARISON_MANIFEST_SCHEMA,
  LEGACY_MANIFEST_SCHEMA,
  PROVIDER_CONFIG_SCHEMA,
  REQUEST_FIELDS_SCHEMA,
} from "./manifestSchemas.ts";
import type {
  BareManifest,
  CommonParameters,
  ComparisonManifest,
  DependencyClosureRecord,
  LegacyManifest,
} from "./manifestSchemas.ts";

/** Inputs shared when assembling an arm baseline manifest body. */
export type BuildArmBodyOptions = {
  arm: Arm;
  common: Readonly<CommonParameters>;
  commonId: string;
  ownedInputs: Readonly<Record<string, string>>;
  closure: Readonly<Record<string, DependencyClosureRecord>>;
  wireGoldenSha256: string;
  runtime: Readonly<ResolvedRuntimePaths>;
};

/** Inputs required to assemble the sealed `magpie-legacy` manifest. */
export type AssembleLegacyOptions = BuildArmBodyOptions & {
  brandEnvValue: string;
  legacyVersion: string;
  vccDigest: Readonly<InstalledDirDigest>;
};

/** Inputs required to assemble `evals/magpie/comparison.v1.json`. */
export type AssembleComparisonOptions = {
  common: Readonly<CommonParameters>;
  commonId: string;
  bareId: string;
  legacyId: string;
  bareGoldenSha: string;
  legacyGoldenSha: string;
};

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
  return sortRecord({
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

/**
 * Builds the canonical common parameters object shared across both arms.
 *
 * @param piBinRel Workspace-relative path to the pinned pi CLI bundle.
 * @param sharedCoreClosure File digest map for `packages/core`.
 * @returns Validated `CommonParameters` record.
 */
export function buildCommonParameters(
  piBinRel: string,
  sharedCoreClosure: Readonly<Record<string, string>>,
): CommonParameters {
  const sortedCore = sortRecord(sharedCoreClosure);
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
  const sortedOwned = sortRecord(ownedInputs);
  const sortedClosure = sortRecord(closure);
  const isLegacy = arm === "magpie-legacy";
  const extensions = isLegacy
    ? _buildExpectedLegacyExtensions(runtime.vccEntryRel)
    : [];
  return {
    schemaVersion: 1,
    commonId,
    common: structuredClone(common),
    wrapperArgv: buildArmArgv(arm),
    wrapperEnv: sortRecord(buildSterileArmEnv({ arm })),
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

/**
 * Assembles and validates the sealed `bare-pi` manifest with its SHA-256 ID.
 *
 * @param options Arm inputs, closures, runtime paths, and golden digest.
 * @returns Validated `BareManifest`.
 */
export function assembleBareManifest(
  options: Readonly<BuildArmBodyOptions>,
): BareManifest {
  const orderedExtensions: string[] = [];
  const bareBody = {
    ..._buildSharedArmFields(options),
    arm: "bare-pi" as const,
    orderedExtensions,
  };
  return BARE_MANIFEST_SCHEMA.parse({
    ...bareBody,
    id: sha256Hex(canonicalizeJson(bareBody)),
  });
}

/**
 * Assembles and validates the sealed `magpie-legacy` manifest with its ID.
 *
 * @param options Arm inputs, brand payload, version, and VCC tree digest.
 * @returns Validated `LegacyManifest`.
 */
export function assembleLegacyManifest(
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

/**
 * Assembles and validates `comparison.v1.json` binding both arms and common
 * parameters.
 *
 * @param options Common parameters, arm IDs, and golden digests.
 * @returns Validated `ComparisonManifest`.
 */
export function assembleComparisonManifest(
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
