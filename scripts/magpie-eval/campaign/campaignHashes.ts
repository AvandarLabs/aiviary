import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import {
  loadCalibrationManifest,
  loadStoredCalibrationManifestForBaseline,
} from "../calibration/calibration.ts";
import type { CalibrationManifest } from "../calibration/calibration.ts";
import type { Campaign, Resource } from "../evidence/schemas.ts";
import { hashDirectoryTree, loadFixture } from "../fixtures/fixtures.ts";
import { loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { readRegularNoFollow } from "../shared/fsNoFollow.ts";
import type {
  CampaignSourceHashes,
  KnownTaskMetadata,
} from "./recoverySchemas.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Default repository root derived from this module's location. */
export const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

const SOURCE_HASH_GROUPS = {
  schedule: [
    "evals/magpie/schedule.v1.json",
    "evals/magpie/outer/tasks.v1.json",
    "scripts/magpie-eval/schedule/schedule.ts",
    "scripts/magpie-eval/schedule/scheduleSchemas.ts",
  ],
  calibration: [
    "evals/magpie/calibration.v1.json",
    "scripts/magpie-eval/calibration/calibration.ts",
    "scripts/magpie-eval/calibration/calibrationTypes.ts",
    "scripts/magpie-eval/calibration/calibrationVerify.ts",
    "scripts/magpie-eval/calibration/deltaCheck.ts",
    "scripts/magpie-eval/calibration/l2ControlProcess/controlProcessVerifyHelpers.ts",
    "scripts/magpie-eval/calibration/l2ControlProcess/l2ControlProcess.ts",
    "scripts/magpie-eval/calibration/l2ControlTypes.ts",
    "scripts/magpie-eval/calibration/l2Controls.ts",
    "scripts/magpie-eval/calibration/manifestLoad.ts",
    "scripts/magpie-eval/calibration/probeExecution.ts",
    "scripts/magpie-eval/calibration/probeSpawn.ts",
    "scripts/magpie-eval/calibration/probeValidate.ts",
    "scripts/magpie-eval/shared/ollamaClient.ts",
  ],
  reducer: [
    "scripts/magpie-eval/report/bootstrap.ts",
    "scripts/magpie-eval/report/bootstrapDraws.ts",
    "scripts/magpie-eval/report/bootstrapStats.ts",
    "scripts/magpie-eval/report/chronology.ts",
    "scripts/magpie-eval/report/pairNormalize.ts",
    "scripts/magpie-eval/report/pairPartition.ts",
    "scripts/magpie-eval/report/report.ts",
    "scripts/magpie-eval/report/reportTypes.ts",
    "scripts/magpie-eval/report/tierSummary.ts",
  ],
  evidenceSchemas: [
    "evals/magpie/evidence.v1.json",
    "scripts/magpie-eval/evidence/atomicIo.ts",
    "scripts/magpie-eval/evidence/attemptSchemas.ts",
    "scripts/magpie-eval/evidence/baseSchemas.ts",
    "scripts/magpie-eval/evidence/campaignSchemas.ts",
    "scripts/magpie-eval/evidence/evidence.ts",
    "scripts/magpie-eval/evidence/leakScan.ts",
    "scripts/magpie-eval/evidence/resourceSchemas.ts",
    "scripts/magpie-eval/evidence/resourceTemplates.ts",
    "scripts/magpie-eval/evidence/safePaths.ts",
    "scripts/magpie-eval/evidence/schemas.ts",
    "scripts/magpie-eval/evidence/scratch.ts",
    "scripts/magpie-eval/evidence/store.ts",
    "scripts/magpie-eval/evidence/summarySchemas.ts",
  ],
  reproductionTemplates: [
    "evals/magpie/runtime/compose.yaml",
    "evals/magpie/runtime/prepare.sh",
    "evals/magpie/runtime/stage.v1.json",
    "evals/magpie/outer/job.yaml",
    "evals/magpie/outer/compose.yaml",
    "evals/magpie/outer/replay.py",
    "evals/magpie/outer/verify_task.py",
    "evals/magpie/inner/eval.yaml",
    "evals/magpie/inner/configs/bare-pi.yaml",
    "evals/magpie/inner/configs/magpie-legacy.yaml",
    "evals/magpie/inner/graders/default.yaml",
    "evals/magpie/inner/graders/check.mjs",
    "evals/magpie/inner/runners/bare-pi.mjs",
    "evals/magpie/inner/runners/magpie-legacy.mjs",
  ],
  adapter: ["evals/magpie/outer/magpie_harbor.py"],
} as const;

/** Reads an existing canonical non-symlink regular file safely. */
export async function readCanonicalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const bytes = await readRegularNoFollow(filePath, label);
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return bytes;
}

/** Hashes repo-relative regular files into one combined SHA-256 digest. */
async function _hashFileList(
  realRoot: string,
  relPaths: readonly string[],
): Promise<string> {
  const entries = await Promise.all(
    relPaths.map(async (relPath) => {
      const full = join(realRoot, ...relPath.split("/"));
      const bytes = await readCanonicalRegularFile(full, relPath);
      return [relPath, sha256Hex(bytes)] as const;
    }),
  );
  return sha256Hex(canonicalizeJson(Object.fromEntries(entries)));
}

/**
 * Computes the 10 clean repository input hashes matching `stageInputs`.
 *
 * @param repoRoot Optional repository root path.
 * @returns Current `Campaign["cleanInputHashes"]`.
 */
export async function getCampaignCleanInputHashesFromRoot(
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<Campaign["cleanInputHashes"]> {
  const realRoot = await realpath(repoRoot);
  const hashOne = async (rel: string): Promise<string> => {
    const full = join(realRoot, ...rel.split("/"));
    return sha256Hex(await readCanonicalRegularFile(full, rel));
  };
  const [
    bareManifest,
    legacyManifest,
    comparisonManifest,
    bareGolden,
    legacyGolden,
    fixturesManifest,
    outerTasksManifest,
    scheduleManifest,
    evidenceManifest,
    toolingTree,
  ] = await Promise.all([
    hashOne("evals/magpie/bare-pi.v1.json"),
    hashOne("birds/magpie-legacy/baseline.v1.json"),
    hashOne("evals/magpie/comparison.v1.json"),
    hashOne("evals/magpie/goldens/bare-pi.v1.json"),
    hashOne("evals/magpie/goldens/magpie-legacy.v1.json"),
    hashOne("evals/magpie/inner/fixtures.v1.json"),
    hashOne("evals/magpie/outer/tasks.v1.json"),
    hashOne("evals/magpie/schedule.v1.json"),
    hashOne("evals/magpie/evidence.v1.json"),
    hashDirectoryTree(join(realRoot, "scripts", "magpie-eval")),
  ]);
  return {
    bareManifest,
    legacyManifest,
    comparisonManifest,
    bareGolden,
    legacyGolden,
    fixturesManifest,
    outerTasksManifest,
    scheduleManifest,
    evidenceManifest,
    tooling: toolingTree.treeHash,
  };
}

/**
 * Computes per-campaign SHA-256 digests for schedule, calibration, reducer,
 * evidence schemas, reproduction templates, and adapter (separate from
 * immutable arm hashes).
 *
 * @param repoRoot Optional repository root path.
 * @returns Validated `CampaignSourceHashes`.
 */
export async function getCampaignSourceHashesFromRoot(
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<CampaignSourceHashes> {
  const realRoot = await realpath(repoRoot);
  const [
    schedule,
    calibration,
    reducer,
    evidenceSchemas,
    reproductionTemplates,
    adapter,
  ] = await Promise.all([
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.schedule),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.calibration),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.reducer),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.evidenceSchemas),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.reproductionTemplates),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.adapter),
  ]);
  return {
    schedule,
    calibration,
    reducer,
    evidenceSchemas,
    reproductionTemplates,
    adapter,
  };
}

/** Loads verified `CalibrationManifest` using default or injected check. */
async function _loadVerifiedCalibrationManifest(
  realRoot: string,
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>,
): Promise<CalibrationManifest> {
  if (verifyRepoBaseline === undefined) {
    return loadCalibrationManifest(realRoot);
  }
  const baseline = await verifyRepoBaseline(realRoot);
  return loadStoredCalibrationManifestForBaseline(realRoot, baseline.commonId);
}

/**
 * Verifies baseline, schedule, calibration, `cleanInputHashes`, and required
 * `sourceHashes` against current repo state without silently resealing.
 *
 * @param campaign Persisted campaign manifest to verify.
 * @param repoRoot Optional repository root path.
 * @param verifyRepoBaseline Optional baseline/calibration verifier.
 * @returns Verified `CalibrationManifest` for downstream step/hash checks.
 */
export async function assertCampaignPinsUnchanged(
  campaign: Readonly<Campaign>,
  repoRoot = DEFAULT_REPO_ROOT,
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(repoRoot);
  const [calibration, cleanHashes, sourceHashes] = await Promise.all([
    _loadVerifiedCalibrationManifest(realRoot, verifyRepoBaseline),
    getCampaignCleanInputHashesFromRoot(realRoot),
    getCampaignSourceHashesFromRoot(realRoot),
  ]);
  const schedule = loadScheduleManifest(realRoot);
  if (calibration.commonId !== campaign.contractId) {
    throw new Error(
      "Campaign contractId pin mismatch; changed inputs require a new campaign.",
    );
  }
  if (schedule.scheduleId !== campaign.scheduleId) {
    throw new Error(
      "Campaign schedule pin drift detected; start a new campaign.",
    );
  }
  if (
    canonicalizeJson(cleanHashes) !==
    canonicalizeJson(campaign.cleanInputHashes)
  ) {
    throw new Error(
      "Campaign cleanInputHashes pin drift detected; changed measurement code or inputs require a new campaign.",
    );
  }
  if (campaign.sourceHashes === undefined) {
    throw new Error(
      "Campaign sourceHashes pin missing; missing source hashes require a new campaign.",
    );
  }
  if (
    canonicalizeJson(sourceHashes) !== canonicalizeJson(campaign.sourceHashes)
  ) {
    throw new Error(
      "Campaign sourceHashes pin drift detected; changed schedule, calibration, reducer, schema, template, or adapter requires a new campaign.",
    );
  }
  return calibration;
}

/**
 * Extracts unambiguous expected arm `configId` pins from `resources`, throwing
 * if either arm contains conflicting calibrated `configId` entries.
 *
 * @param resources Persisted calibration resources.
 * @returns Unique expected `configId` per arm when present.
 */
export function getExpectedArmConfigsFromManifest(
  resources: readonly Resource[],
): Partial<Record<Arm, string>> {
  const seen: Record<Arm, Set<string>> = {
    "bare-pi": new Set(),
    "magpie-legacy": new Set(),
  };
  resources.forEach((resource) => {
    const isBare =
      resource.arm === "bare-pi" &&
      (resource.calibrationLabel === "bare" ||
        resource.calibrationLabel === "arm-final");
    const isLegacy =
      resource.arm === "magpie-legacy" &&
      (resource.calibrationLabel === "addendum" ||
        resource.calibrationLabel === "arm-final");
    if (isBare || isLegacy) {
      seen[resource.arm].add(resource.configId);
    }
  });
  if (seen["bare-pi"].size > 1 || seen["magpie-legacy"].size > 1) {
    throw new Error("Conflicting calibrated arm configId pins in resources.");
  }
  return {
    "bare-pi": seen["bare-pi"].size === 1 ? [...seen["bare-pi"]][0] : undefined,
    "magpie-legacy":
      seen["magpie-legacy"].size === 1
        ? [...seen["magpie-legacy"]][0]
        : undefined,
  };
}

/** Loads known immutable task bytes and evidence hashes for `slot`. */
export async function getKnownTaskMetadataFromInputs(options: {
  slot: Readonly<Slot>;
  repoRoot?: string;
  stagedCacheDir?: string;
}): Promise<KnownTaskMetadata | undefined> {
  if (options.slot.tier === "inner") {
    try {
      const fixture = await loadFixture(
        options.slot.task,
        options.repoRoot ?? DEFAULT_REPO_ROOT,
      );
      return {
        fixtureOrInstructionHash: `sha256:${fixture.publicTreeHash}`,
        verifierHash: `sha256:${fixture.verifierHash}`,
        taskBytes: Buffer.byteLength(fixture.prompt, "utf8"),
      };
    } catch {
      return undefined;
    }
  }
  if (options.stagedCacheDir === undefined) {
    return undefined;
  }
  const taskDir = join(options.stagedCacheDir, "tasks", options.slot.task);
  try {
    const [instructionBytes, testsTree] = await Promise.all([
      readCanonicalRegularFile(
        join(taskDir, "instruction.md"),
        "instruction.md",
      ),
      hashDirectoryTree(join(taskDir, "tests")),
    ]);
    if (instructionBytes.byteLength < 1) {
      return undefined;
    }
    return {
      fixtureOrInstructionHash: `sha256:${sha256Hex(instructionBytes)}`,
      verifierHash: `sha256:${testsTree.treeHash}`,
      taskBytes: instructionBytes.byteLength,
    };
  } catch {
    return undefined;
  }
}
