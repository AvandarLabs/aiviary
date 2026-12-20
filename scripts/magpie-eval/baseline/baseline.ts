import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  assembleBareManifest,
  assembleComparisonManifest,
  assembleLegacyManifest,
  buildCommonParameters,
} from "./armManifests.ts";
import {
  canonicalizeJson,
  readJsonWithSchema,
  sha256Hex,
} from "./canonicalJson.ts";
import { collectWorkspaceBaselineData } from "./dependencyClosure.ts";
import {
  BARE_MANIFEST_SCHEMA,
  COMPARISON_MANIFEST_SCHEMA,
  LEGACY_MANIFEST_SCHEMA,
  WIRE_GOLDEN_SCHEMA,
} from "./manifestSchemas.ts";
import type {
  BareManifest,
  BuildBaselineArtifactsOptions,
  ComparisonManifest,
  LegacyManifest,
  VerifiedBaseline,
  WireGolden,
} from "./manifestSchemas.ts";

export { canonicalizeJson, sha256Hex } from "./canonicalJson.ts";
export {
  COMMON_EVAL_FLAGS,
  LEGACY_SOURCE_SHA,
  OMITTED_REQUEST_FIELDS,
} from "./manifestConstants.ts";
export type {
  AssertWireOptions,
  BareManifest,
  BuildBaselineArtifactsOptions,
  CommonParameters,
  ComparisonManifest,
  DependencyClosureRecord,
  ExtractWireFingerprintOptions,
  LegacyManifest,
  PromptSectionName,
  SectionFingerprint,
  ToolFingerprint,
  VerifiedBaseline,
  WireGolden,
} from "./manifestSchemas.ts";
export { assertWire, extractWireFingerprint } from "./wireGolden.ts";

type StoredBaselineFiles = {
  bareStored: BareManifest;
  legacyStored: LegacyManifest;
  comparisonStored: ComparisonManifest;
  bareGolden: WireGolden;
  legacyGolden: WireGolden;
  legacyVersion: string;
};

/** Reads `version` from `birds/magpie-legacy/package.json`. */
async function _readLegacyPackageVersion(realRoot: string): Promise<string> {
  const pkgPath = join(realRoot, "birds", "magpie-legacy", "package.json");
  const parsed = await readJsonWithSchema(
    pkgPath,
    z.looseObject({ version: z.string().min(1) }),
    "magpie-legacy package.json",
  );
  return parsed.version;
}

/** Asserts two canonicalized values are identical, throwing otherwise. */
function _assertCanonicalEqual(
  actual: unknown,
  expected: unknown,
  message: string,
): void {
  if (canonicalizeJson(actual) !== canonicalizeJson(expected)) {
    throw new Error(message);
  }
}

/** Loads both committed wire golden files from `realRoot`. */
async function _loadStoredWireGoldens(
  realRoot: string,
): Promise<{ bareGolden: WireGolden; legacyGolden: WireGolden }> {
  const goldensDir = join(realRoot, "evals", "magpie", "goldens");
  const [bareGolden, legacyGolden] = await Promise.all([
    readJsonWithSchema(
      join(goldensDir, "bare-pi.v1.json"),
      WIRE_GOLDEN_SCHEMA,
      "goldens/bare-pi.v1.json",
    ),
    readJsonWithSchema(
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
      readJsonWithSchema(
        join(realRoot, "evals", "magpie", "bare-pi.v1.json"),
        BARE_MANIFEST_SCHEMA,
        "bare-pi.v1.json",
      ),
      readJsonWithSchema(
        join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
        LEGACY_MANIFEST_SCHEMA,
        "birds/magpie-legacy/baseline.v1.json",
      ),
      readJsonWithSchema(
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
 * Computes all five baseline artifact payloads from `root` and real-CLI wire
 * goldens. Does not write files; callers persist explicitly during freeze or
 * review.
 *
 * @param options Root path, wire goldens, legacy brand JSON, and version.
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
  const data = await collectWorkspaceBaselineData(realRoot);
  const common = buildCommonParameters(data.runtime.piBinRel, data.sharedCore);
  const commonId = sha256Hex(canonicalizeJson(common));
  const bareGoldenSha = sha256Hex(canonicalizeJson(options.bareGolden));
  const legacyGoldenSha = sha256Hex(canonicalizeJson(options.legacyGolden));
  const bare = assembleBareManifest({
    arm: "bare-pi",
    common,
    commonId,
    ownedInputs: data.bareOwned,
    closure: data.bareClosure,
    wireGoldenSha256: bareGoldenSha,
    runtime: data.runtime,
  });
  const legacy = assembleLegacyManifest({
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
  const comparison = assembleComparisonManifest({
    common,
    commonId,
    bareId: bare.id,
    legacyId: legacy.id,
    bareGoldenSha,
    legacyGoldenSha,
  });
  return { bare, legacy, comparison };
}

/**
 * Verifies every sealed baseline manifest, wire golden hash, owned input,
 * shared core runtime file, lockfile SRI/peer closure, actual installed
 * package bytes, and `@sting8k/pi-vcc` `import.meta.resolve` entry under
 * `root`.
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
