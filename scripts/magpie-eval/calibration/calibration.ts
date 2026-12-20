import { readEvidence } from "../evidence/evidence.ts";
import type { Resource } from "../evidence/schemas.ts";
import {
  assertExpectedLoadedModel,
  assertExpectedModelPrecheck,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
} from "../shared/ollamaClient.ts";
import type {
  AssertExpectedLoadedModelOptions,
  InstalledModelMetadata,
  LoadedModelMetadata,
} from "../shared/ollamaClient.ts";
import {
  acquireMachineLock,
  assertMachineLockClearOrOwned,
  DEFAULT_MACHINE_LOCK_PATH,
} from "../supervisor/supervisor.ts";
import {
  CALIBRATION_NEUTRAL_BYTES,
  CALIBRATION_NEUTRAL_INPUT,
  DEFAULT_CALIBRATION_UPSTREAM,
  DEFAULT_REPO_ROOT,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
} from "./calibrationTypes.ts";
import type {
  CalibrateOptions,
  CalibrationInteraction,
  CalibrationManifest,
  CalibrationProbeObservation,
  CalibrationProbeRunner,
  CalibrationStepSpec,
  DefaultCalibrationProbeExecutor,
  DefaultProbeExecOptions,
  DefaultProbeExecResult,
  L2ControlVerification,
  ReconcileCalibrationOptions,
  ReconciledCalibration,
  UnmodifiedLegacyProbeSpec,
  VerifyPersistedCalibrationOptions,
} from "./calibrationTypes.ts";
import {
  assertCampaignNotPopulatedForCalibration,
  buildPairedOverheadInputs,
  persistCalibrationEvidence,
  verifyL2Controls,
  verifyPersistedCalibration,
} from "./calibrationVerify.ts";
import { reconcileCalibrationSeries } from "./deltaCheck.ts";
import {
  runLiveL2Controls,
  verifyObserveLogLocalRoutes,
} from "./l2Controls.ts";
import type { RunLiveL2ControlsOptions } from "./l2Controls.ts";
import {
  buildCalibrationManifest,
  getCalibrationIdFromResources,
  loadCalibrationManifest,
  loadStoredCalibrationManifestForBaseline,
  getConfigIdFromCalibrationStep,
} from "./manifestLoad.ts";
import {
  collectCalibrationObservations,
  createDefaultProbeRunner,
} from "./probeExecution.ts";

/** Gets the campaign `runId` for lock metadata, falling back if unpersisted. */
async function _getCalibrationRunId(out: string): Promise<string> {
  try {
    const existing = await readEvidence(out);
    return existing.campaign.runId;
  } catch {
    return "run-cal0000";
  }
}

/** Pre-checks installed digest and rejects wrong context only if loaded. */
async function _assertPrecheckModelReady(
  upstream: URL,
  observeModel: (upstream?: URL) => Promise<InstalledModelMetadata>,
): Promise<void> {
  const observed = await observeModel(upstream);
  if (observed.modelDigest !== EXPECTED_MODEL_DIGEST) {
    throw new Error(
      `L2 model digest mismatch: expected ${EXPECTED_MODEL_DIGEST}, got ${observed.modelDigest}.`,
    );
  }
  if (
    observed.activeContext !== undefined &&
    observed.activeContext !== EXPECTED_ACTIVE_CONTEXT
  ) {
    throw new Error(
      `L2 active context mismatch: expected ${EXPECTED_ACTIVE_CONTEXT}, got ${observed.activeContext}.`,
    );
  }
}

/** Verifies loaded Ollama digest and `131072` active context after probes. */
async function _assertLoadedModelReady(
  upstream: URL,
  observeModel: (upstream?: URL) => Promise<InstalledModelMetadata>,
): Promise<void> {
  const observed = await observeModel(upstream);
  if (observed.modelDigest !== EXPECTED_MODEL_DIGEST) {
    throw new Error(
      `L2 model digest mismatch: expected ${EXPECTED_MODEL_DIGEST}, got ${observed.modelDigest}.`,
    );
  }
  if (observed.activeContext !== EXPECTED_ACTIVE_CONTEXT) {
    throw new Error(
      `L2 active context mismatch: expected ${EXPECTED_ACTIVE_CONTEXT}, got ${String(observed.activeContext)}.`,
    );
  }
}

/** Returns true when model metadata should be observed around probes. */
function _shouldObserveModelMetadata(
  options: Readonly<CalibrateOptions>,
): boolean {
  return (
    options.observeLoadedModel !== undefined ||
    (options.enforceModelChecks === true &&
      options.runL2Controls === undefined &&
      options.l2Controls === undefined)
  );
}

/** Collects and verifies L2 controls plus post-probe loaded model residency. */
async function _verifyCalibrationBeforePersist(
  options: Readonly<CalibrateOptions>,
  manifest: Readonly<CalibrationManifest>,
  root: string,
  upstream: URL,
): Promise<L2ControlVerification | undefined> {
  const controlOptions: RunLiveL2ControlsOptions = {
    root,
    upstream,
    path: options.path,
  };
  const resolvedL2Controls =
    options.l2Controls !== undefined
      ? options.l2Controls
      : options.runL2Controls !== undefined
        ? await options.runL2Controls(controlOptions)
        : options.enforceModelChecks === true
          ? await runLiveL2Controls(controlOptions)
          : undefined;
  if (resolvedL2Controls !== undefined) {
    verifyL2Controls(resolvedL2Controls, manifest);
  }
  if (_shouldObserveModelMetadata(options)) {
    await _assertLoadedModelReady(
      upstream,
      options.observeLoadedModel ?? observeLoadedModelMetadata,
    );
  }
  return resolvedL2Controls;
}

/** Runs probes with either a custom or default runner and reconciles them. */
async function _executeAndReconcileProbes(options: {
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  calibrateOptions: Readonly<CalibrateOptions>;
}): Promise<ReconciledCalibration> {
  const { manifest, root, upstream, calibrateOptions } = options;
  const defaultHandle =
    calibrateOptions.runProbe === undefined
      ? await createDefaultProbeRunner({
          manifest,
          root,
          upstream,
          execProbe: calibrateOptions.execProbe,
        })
      : undefined;
  try {
    const runProbe = calibrateOptions.runProbe ?? defaultHandle!.runProbe;
    const { stepObservations, unmodifiedLegacy } =
      await collectCalibrationObservations(manifest, runProbe);
    return reconcileCalibrationSeries({
      manifest,
      steps: stepObservations,
      unmodifiedLegacy,
      root,
    });
  } finally {
    await defaultHandle?.dispose();
  }
}

/** Executes probes, L2 controls, verification, and persistence under lock. */
async function _runCalibrateUnderLock(
  out: string,
  options: Readonly<CalibrateOptions>,
): Promise<Resource[]> {
  if (options.persist !== false) {
    await assertCampaignNotPopulatedForCalibration(out);
  }
  const root = options.root ?? DEFAULT_REPO_ROOT;
  const upstream = options.upstream ?? DEFAULT_CALIBRATION_UPSTREAM;
  if (_shouldObserveModelMetadata(options)) {
    await _assertPrecheckModelReady(
      upstream,
      options.observeLoadedModel ?? observeInstalledModelMetadata,
    );
  }
  const manifest = await loadCalibrationManifest(root);
  const reconciled = await _executeAndReconcileProbes({
    manifest,
    root,
    upstream,
    calibrateOptions: options,
  });
  const l2Controls = await _verifyCalibrationBeforePersist(
    options,
    manifest,
    root,
    upstream,
  );
  if (options.persist !== false) {
    await persistCalibrationEvidence({
      out,
      manifest,
      reconciled,
      l2Controls,
    });
  }
  return reconciled.resources;
}

/**
 * Runs the fixed 8-step calibration probe chain plus the separate unmodified
 * `magpie-legacy` equivalence check under the machine-wide evaluation lock,
 * validates L2 controls and local model residency before persisting sanitized
 * `resources.json` and `campaign.json` to `out`.
 *
 * @param out Private campaign evidence destination directory.
 * @param options Probe runner, L2 controls, lock, and verification options.
 * @returns Validated 8-element `Resource[]` array.
 */
export async function calibrate(
  out: string,
  options: Readonly<CalibrateOptions> = {},
): Promise<Resource[]> {
  if (options.campaignLock !== undefined) {
    return _runCalibrateUnderLock(out, options);
  }
  const lockPath = options.lockPath ?? DEFAULT_MACHINE_LOCK_PATH;
  await assertMachineLockClearOrOwned(lockPath);
  const runId = await _getCalibrationRunId(out);
  const ownedLock = await acquireMachineLock({ lockPath, runId });
  try {
    return await _runCalibrateUnderLock(out, options);
  } finally {
    try {
      await assertMachineLockClearOrOwned(lockPath, ownedLock);
      await ownedLock.release();
    } catch {
      // Do not unlink a lock file whose ownership was lost.
    }
  }
}

export {
  assertCampaignNotPopulatedForCalibration,
  assertExpectedLoadedModel,
  assertExpectedModelPrecheck,
  buildCalibrationManifest,
  buildPairedOverheadInputs,
  CALIBRATION_NEUTRAL_BYTES,
  CALIBRATION_NEUTRAL_INPUT,
  getCalibrationIdFromResources,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  loadStoredCalibrationManifestForBaseline,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
  reconcileCalibrationSeries,
  getConfigIdFromCalibrationStep,
  runLiveL2Controls,
  verifyL2Controls,
  verifyObserveLogLocalRoutes,
  verifyPersistedCalibration,
};
export type {
  AssertExpectedLoadedModelOptions,
  CalibrateOptions,
  CalibrationInteraction,
  CalibrationManifest,
  CalibrationProbeObservation,
  CalibrationProbeRunner,
  CalibrationStepSpec,
  DefaultCalibrationProbeExecutor,
  DefaultProbeExecOptions,
  DefaultProbeExecResult,
  InstalledModelMetadata,
  L2ControlVerification,
  LoadedModelMetadata,
  ReconcileCalibrationOptions,
  ReconciledCalibration,
  RunLiveL2ControlsOptions,
  UnmodifiedLegacyProbeSpec,
  VerifyPersistedCalibrationOptions,
};
