import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeEvidencePath } from "../evidence/evidence.ts";
import type { Campaign } from "../evidence/schemas.ts";
import { loadOuterTasks } from "../schedule/schedule.ts";
import { verifyStagedDependencies } from "./stageAssets.ts";
import { verifyStagedOuterTasks } from "./stageOuterTasks.ts";
import {
  createLazyOfflineHarborEnv,
  runRequiredL1SuiteControls,
} from "./stageL1Checks.ts";
import {
  createDefaultDockerInspector,
  createDefaultTaskVerifier,
  observeOllamaVersions,
  requireResolvedStageManifest,
  verifyHostDockerPlatform,
} from "./stageManifest.ts";
import { runDefaultOuterControl } from "./stageOuterControls.ts";
import {
  buildStagedCampaign,
  persistStagedCampaign,
  reserveStageDestination,
} from "./stagePersist.ts";
import type {
  DockerHostInfo,
  DockerStageInspector,
  StageInputsOptions,
  StageManifest,
  VerifierControlRequest,
} from "./stageTypes.ts";

export { classifyVerifierControl } from "./stageOuterTasks.ts";
export { formatL1RecoveryRecordLocation } from "./stageL1Checks.ts";
export {
  buildOfflineStageUvEnv,
  loadStageManifest,
  parseDockerImageInspectJson,
  parseOllamaApiVersionJson,
  parseOllamaVersionOutput,
} from "./stageManifest.ts";
export {
  buildOuterControlPrepCommands,
  buildOuterControlVerifierExecArgs,
} from "./stageOuterControls.ts";
export { assertUnoccupiedCampaignDestination } from "./stagePersist.ts";
export {
  buildForcedTimeoutOuterOptions,
  classifyForcedTimeoutControl,
  createForcedTimeoutClock,
  extractVerifiedWorkspaceArchive,
  getLateWriteDeltaFromByteCounts,
} from "./stageTimeoutControl.ts";
export {
  LATE_WRITE_FILE,
  REQUIRED_VERIFIER_WHEELS,
  STAGE_MANIFEST_RESOLVED_SCHEMA,
} from "./stageTypes.ts";
export type {
  AnyStageManifest,
  BuildForcedTimeoutOuterOptionsInput,
  BuildOfflineStageUvEnvOptions,
  ClassifyVerifierControlOptions,
  DockerHostInfo,
  DockerImageInfo,
  DockerStageInspector,
  ForcedTimeoutControlRow,
  L1ControlVerdict,
  OllamaVersionObservation,
  StagedTaskVerifier,
  StageInputsOptions,
  StageL1SuiteControls,
  StageManifest,
  VerifiedTaskHashes,
  VerifierControlOutcome,
  VerifierControlRequest,
  VerifierControlRunner,
} from "./stageTypes.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

type VerifyStageAssetsOptions = {
  stageOptions: Readonly<StageInputsOptions>;
  repoRoot: string;
  canonicalInputs: string;
  manifest: Readonly<StageManifest>;
};

/** Runs outer task checks and L1 suite controls under offline uv env. */
async function _verifyTasksAndL1Controls(
  options: Readonly<VerifyStageAssetsOptions>,
  inspector: Readonly<DockerStageInspector>,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): Promise<void> {
  const { stageOptions, repoRoot, canonicalInputs, manifest } = options;
  const controlRunner =
    stageOptions.controlRunner ??
    ((request: Readonly<VerifierControlRequest>) => {
      return runDefaultOuterControl({
        repoRoot,
        inputsDir: canonicalInputs,
        request,
      });
    });
  await verifyStagedOuterTasks({
    inputsDir: canonicalInputs,
    manifest,
    inspector,
    taskVerifier:
      stageOptions.taskVerifier ??
      createDefaultTaskVerifier(repoRoot, getOfflineUvEnv),
    controlRunner,
  });
  await runRequiredL1SuiteControls({
    repoRoot,
    inputsDir: canonicalInputs,
    manifest,
    uvCacheDir: stageOptions.uvCacheDir,
    uvPythonInstallDir: stageOptions.uvPythonInstallDir,
    upstream: stageOptions.upstream,
    toolPath: stageOptions.toolPath,
    dockerHost: stageOptions.dockerHost,
    dockerComposePluginPath: stageOptions.dockerComposePluginPath,
    getOfflineUvEnv,
    overrides: stageOptions.suiteControls,
  });
}

/** Verifies host Docker platform, dependencies, tasks, and L1 controls. */
async function _verifyAllStageAssetsAndControls(
  options: Readonly<VerifyStageAssetsOptions>,
): Promise<DockerHostInfo> {
  const { stageOptions, canonicalInputs, manifest } = options;
  const inspector =
    stageOptions.dockerInspector ?? createDefaultDockerInspector();
  const hostInfo = await verifyHostDockerPlatform(inspector, manifest.platform);
  await verifyStagedDependencies(canonicalInputs, manifest, inspector);
  const offlineHarbor = createLazyOfflineHarborEnv({
    inputsDir: canonicalInputs,
    manifest,
    overrideUvCacheDir: stageOptions.uvCacheDir,
    uvPythonInstallDir: stageOptions.uvPythonInstallDir,
    toolPath: stageOptions.toolPath,
  });
  try {
    await _verifyTasksAndL1Controls(options, inspector, offlineHarbor.getEnv);
    return hostInfo;
  } finally {
    await offlineHarbor.cleanup();
  }
}

/** Executes verified offline staging while the reservation lock is held. */
async function _executeReservedStage(options: {
  stageOptions: Readonly<StageInputsOptions>;
  repoRoot: string;
  canonicalInputs: string;
  canonicalOut: string;
}): Promise<Campaign> {
  const { stageOptions, repoRoot, canonicalInputs, canonicalOut } = options;
  loadOuterTasks(repoRoot);
  const manifest = await requireResolvedStageManifest(
    repoRoot,
    stageOptions.manifestPath,
  );
  const hostInfo = await _verifyAllStageAssetsAndControls({
    stageOptions,
    repoRoot,
    canonicalInputs,
    manifest,
  });
  const ollamaVersions = await observeOllamaVersions(stageOptions);
  const campaign = await buildStagedCampaign({
    repoRoot,
    manifest,
    hostInfo,
    ollamaVersions,
    runId: stageOptions.runId,
    revision: stageOptions.revision,
  });
  await persistStagedCampaign({
    stageOptions,
    canonicalInputs,
    canonicalOut,
    manifest,
    campaign,
  });
  return campaign;
}

/**
 * Verifies offline staged assets and L1 controls (inner, outer, Harbor
 * adapter, isolation/env, and forced timeout) without network access, then
 * persists `campaign.json` to an unoccupied destination.
 *
 * @param options Private `inputs` and `out` dirs plus optional overrides.
 * @returns Validated `Campaign` record with `gates.L1 === "passed"`.
 */
export async function stageInputs(
  options: Readonly<StageInputsOptions>,
): Promise<Campaign> {
  const repoRoot = await realpath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const { canonical: canonicalInputs } = await assertSafeEvidencePath(
    options.inputs,
    "stage inputs directory",
  );
  const { canonical: canonicalOut } = await assertSafeEvidencePath(
    options.out,
    "campaign destination",
  );
  const reservation = await reserveStageDestination(canonicalOut);
  try {
    return await _executeReservedStage({
      stageOptions: options,
      repoRoot,
      canonicalInputs,
      canonicalOut,
    });
  } finally {
    await reservation.release();
  }
}
