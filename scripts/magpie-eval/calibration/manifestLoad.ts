import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { buildPiTheme } from "@avandar/aiviary-core";
import type { z } from "zod";
import {
  buildArmArgv,
  EVAL_CWD,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  canonicalizeJson,
  sha256Hex,
  verifyBaseline,
} from "../baseline/baseline.ts";
import {
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  CALIBRATION_LABELS,
  CALIBRATION_PROBE_LABELS,
  getExpectedOrderedResources,
  PINNED_PI_BIN_PATH,
  PINNED_VCC_ENTRY_PATH,
} from "../evidence/schemas.ts";
import type { Resource } from "../evidence/schemas.ts";
import { SCHEDULE_MODEL } from "../schedule/schedule.ts";
import {
  BRAND_THEME_INPUT_SCHEMA,
  CALIBRATION_MANIFEST_SCHEMA,
  CALIBRATION_NEUTRAL_BYTES,
  CALIBRATION_NEUTRAL_INPUT,
  CALIBRATION_STEP_SPEC_SCHEMA,
  CANONICAL_PACKAGE_DIR,
  CANONICAL_SESSION_DIR,
  DEFAULT_REPO_ROOT,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  LAUNCH_ROOT,
  LEGACY_MANIFEST_SLICE_SCHEMA,
  LEGACY_SYSTEM_MD_PATH,
  LEGACY_THEME_PATH,
  readJsonNoFollow,
} from "./calibrationTypes.ts";
import type {
  CalibrationManifest,
  CalibrationStepSpec,
} from "./calibrationTypes.ts";

/** Resolves pinned SHA-256 hashes for ordered calibration resources. */
function _buildResourceHashLookup(
  legacyManifest: Readonly<z.infer<typeof LEGACY_MANIFEST_SLICE_SCHEMA>>,
): Record<string, string> {
  const rawBrand = legacyManifest.controlledEnv["AIVIARY_BRAND"];
  if (rawBrand === undefined) {
    throw new Error("magpie-legacy baseline is missing AIVIARY_BRAND.");
  }
  const brand = BRAND_THEME_INPUT_SCHEMA.parse(JSON.parse(rawBrand));
  const themeJson = `${JSON.stringify(buildPiTheme(brand), undefined, 2)}\n`;
  const themeSha = sha256Hex(themeJson);
  return {
    [`${EVAL_WORKSPACE_ROOT}/packages/core/extensions/branding.ts`]:
      legacyManifest.common.sharedCoreClosure[
        "packages/core/extensions/branding.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/extensions/magpieModelLock.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/extensions/magpieModelLock.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/read-dir-redirect.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/vendor/read-dir-redirect.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/repetition-loop-abort.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/vendor/repetition-loop-abort.ts"
      ]!,
    [PINNED_VCC_ENTRY_PATH]: legacyManifest.vcc.files["index.ts"]!,
    [LEGACY_SYSTEM_MD_PATH]:
      legacyManifest.ownedInputs["birds/magpie-legacy/SYSTEM.md"]!,
    [LEGACY_THEME_PATH]: themeSha,
  };
}

/** Builds the 8 ordered `CalibrationStepSpec` entries from sealed templates. */
function _buildStepSpecs(
  hashByPath: Readonly<Record<string, string>>,
): CalibrationStepSpec[] {
  return CALIBRATION_PROBE_LABELS.map((label, step) => {
    const arm: Arm = label === "bare" ? "bare-pi" : "magpie-legacy";
    const childArgv = buildCalibrationChildArgv(label);
    const allowedWrappers = buildAllowedWrapperArgv({
      arm,
      calibrationLabel: label,
    });
    const wrapperArgv = label === "bare" ? buildArmArgv("bare-pi") : childArgv;
    if (
      !allowedWrappers.some((candidate) => {
        return canonicalizeJson(candidate) === canonicalizeJson(wrapperArgv);
      })
    ) {
      throw new Error(`Calibration wrapperArgv not allowlisted for ${label}.`);
    }
    const orderedResources = getExpectedOrderedResources(label).map(
      (entry, index) => {
        const sha256 = hashByPath[entry.path];
        if (sha256 === undefined) {
          throw new Error(
            `Missing pinned hash for calibration resource ${entry.path}.`,
          );
        }
        return {
          order: index + 1,
          kind: entry.kind,
          path: entry.path,
          sha256,
        };
      },
    );
    return CALIBRATION_STEP_SPEC_SCHEMA.parse({
      step,
      label,
      arm,
      wrapperArgv,
      childArgv,
      orderedResources,
    });
  });
}

/**
 * Builds the canonical `evals/magpie/calibration.v1.json` manifest from sealed
 * baseline artifacts under `root` without writing to disk.
 *
 * @param root Optional repository root.
 * @returns Deterministically populated `CalibrationManifest`.
 */
export async function buildCalibrationManifest(
  root = DEFAULT_REPO_ROOT,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const verified = await verifyBaseline(realRoot);
  const legacySlice = await readJsonNoFollow(
    join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
    LEGACY_MANIFEST_SLICE_SCHEMA,
    "birds/magpie-legacy/baseline.v1.json",
  );
  const hashByPath = _buildResourceHashLookup(legacySlice);
  const steps = _buildStepSpecs(hashByPath);
  const body = {
    schemaVersion: 1 as const,
    bareId: verified.bareId,
    legacyId: verified.legacyId,
    commonId: verified.commonId,
    brandEnvSha256: legacySlice.brandEnvSha256,
    legacyVersion: legacySlice.birdPackage.version,
    piBinPath: PINNED_PI_BIN_PATH,
    vccEntryPath: PINNED_VCC_ENTRY_PATH,
    neutralInput: CALIBRATION_NEUTRAL_INPUT,
    neutralInputBytes: CALIBRATION_NEUTRAL_BYTES,
    neutralInputSha256: sha256Hex(CALIBRATION_NEUTRAL_INPUT),
    cwd: EVAL_CWD,
    packageDir: CANONICAL_PACKAGE_DIR,
    sessionDir: CANONICAL_SESSION_DIR,
    model: SCHEDULE_MODEL,
    expectedModelDigest: EXPECTED_MODEL_DIGEST,
    expectedActiveContext: EXPECTED_ACTIVE_CONTEXT,
    allowedLabels: [...CALIBRATION_LABELS],
    steps,
  };
  return CALIBRATION_MANIFEST_SCHEMA.parse({
    ...body,
    calibrationSpecId: sha256Hex(canonicalizeJson(body)),
  });
}

/**
 * Loads `evals/magpie/calibration.v1.json`, verifies its `calibrationSpecId`
 * self-digest, and confirms `commonId` matches `expectedCommonId`.
 *
 * @param root Repository root path.
 * @param expectedCommonId Verified baseline `commonId`.
 * @returns Verified `CalibrationManifest`.
 */
export async function loadStoredCalibrationManifestForBaseline(
  root: string,
  expectedCommonId: string,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const stored = await readJsonNoFollow(
    join(realRoot, "evals", "magpie", "calibration.v1.json"),
    CALIBRATION_MANIFEST_SCHEMA,
    "evals/magpie/calibration.v1.json",
  );
  const { calibrationSpecId, ...body } = stored;
  if (sha256Hex(canonicalizeJson(body)) !== calibrationSpecId) {
    throw new Error(
      "evals/magpie/calibration.v1.json failed calibrationSpecId verification.",
    );
  }
  if (stored.commonId !== expectedCommonId) {
    throw new Error(
      "evals/magpie/calibration.v1.json commonId drifted from verified baseline.",
    );
  }
  return stored;
}

/**
 * Loads and verifies `evals/magpie/calibration.v1.json` against the sealed
 * baseline manifests and templates, failing closed on any drift.
 *
 * @param root Optional repository root.
 * @returns Verified `CalibrationManifest`.
 */
export async function loadCalibrationManifest(
  root = DEFAULT_REPO_ROOT,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const stored = await readJsonNoFollow(
    join(realRoot, "evals", "magpie", "calibration.v1.json"),
    CALIBRATION_MANIFEST_SCHEMA,
    "evals/magpie/calibration.v1.json",
  );
  const expected = await buildCalibrationManifest(realRoot);
  if (canonicalizeJson(stored) !== canonicalizeJson(expected)) {
    throw new Error(
      "evals/magpie/calibration.v1.json drifted from canonical calibration contract.",
    );
  }
  return stored;
}

/** Builds the deterministic `controlledEnv` object for a calibration step. */
export function buildControlledEnv(
  step: Readonly<CalibrationStepSpec>,
  manifest: Readonly<CalibrationManifest>,
): Resource["controlledEnv"] {
  const baseEnv: Resource["controlledEnv"] = {
    HOME: `${LAUNCH_ROOT}/home`,
    USERPROFILE: `${LAUNCH_ROOT}/home`,
    XDG_CONFIG_HOME: `${LAUNCH_ROOT}/xdg/config`,
    XDG_CACHE_HOME: `${LAUNCH_ROOT}/xdg/cache`,
    XDG_DATA_HOME: `${LAUNCH_ROOT}/xdg/data`,
    XDG_STATE_HOME: `${LAUNCH_ROOT}/xdg/state`,
    TMPDIR: `${LAUNCH_ROOT}/tmp`,
    TMP: `${LAUNCH_ROOT}/tmp`,
    TEMP: `${LAUNCH_ROOT}/tmp`,
    PI_CODING_AGENT_DIR: `${LAUNCH_ROOT}/agent`,
    PI_PACKAGE_DIR: CANONICAL_PACKAGE_DIR,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
  if (step.label === "bare") {
    return baseEnv;
  }
  return {
    ...baseEnv,
    AIVIARY_BIRD_VERSION: manifest.legacyVersion,
    AIVIARY_BRAND_SHA256: manifest.brandEnvSha256,
  };
}

/**
 * Computes the deterministic `configId` for one ordered calibration step.
 *
 * @param stepSpec Ordered step specification from `CalibrationManifest`.
 * @param manifest Verified `CalibrationManifest`.
 * @returns 64-character lowercase hex `configId`.
 */
export function getConfigIdFromCalibrationStep(
  stepSpec: Readonly<CalibrationStepSpec>,
  manifest: Readonly<CalibrationManifest>,
): string {
  if (stepSpec.label === "bare") {
    return manifest.bareId;
  }
  if (stepSpec.label === "addendum") {
    return manifest.legacyId;
  }
  return sha256Hex(
    canonicalizeJson({
      commonId: manifest.commonId,
      label: stepSpec.label,
      childArgv: stepSpec.childArgv,
      orderedResources: stepSpec.orderedResources,
    }),
  );
}

/**
 * Computes the canonical SHA-256 calibration identity over ordered resources.
 *
 * @param resources Ordered calibration `Resource[]` array.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function getCalibrationIdFromResources(
  resources: readonly Resource[],
): string {
  return sha256Hex(canonicalizeJson(resources));
}
