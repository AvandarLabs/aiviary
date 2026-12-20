import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson } from "../baseline/baseline.ts";
import { readEvidence, saveEvidence } from "../evidence/evidence.ts";
import { RESOURCE_SCHEMA } from "../evidence/schemas.ts";
import type { Attempt, ObservedCount, Resource } from "../evidence/schemas.ts";
import type { InitialInput } from "../meter/meter.ts";
import { MARKERS_POPULATED_CHECK_SCHEMA } from "./calibrationTypes.ts";
import type {
  CalibrationManifest,
  CalibrationStepSpec,
  L2ControlVerification,
  ReconciledCalibration,
  VerifyPersistedCalibrationOptions,
} from "./calibrationTypes.ts";
import {
  buildControlledEnv,
  getCalibrationIdFromResources,
  getConfigIdFromCalibrationStep,
} from "./manifestLoad.ts";

/** Rejects conflicting calibrated arm `configId` pins before step checks. */
function _assertNoConflictingArmConfigIds(
  resources: readonly Resource[],
): void {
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
}

/** Verifies observed token count and signed byte/token deltas for one step. */
function _assertCalibrationDeltasMatch(
  resource: Readonly<Resource>,
  previous: Readonly<Resource> | undefined,
  label: string,
): void {
  if (
    resource.initialServerTokens.status !== "observed" ||
    resource.signedCalibrationDeltas.bytes.status !== "observed" ||
    resource.signedCalibrationDeltas.serverTokens.status !== "observed"
  ) {
    throw new Error(
      `Calibration step ${label} must record observed tokens and signed deltas.`,
    );
  }
  const expectedByteDelta =
    previous === undefined
      ? 0
      : resource.resourceByteCounts.totalBytes -
        previous.resourceByteCounts.totalBytes;
  const expectedTokenDelta =
    previous === undefined || previous.initialServerTokens.status !== "observed"
      ? 0
      : resource.initialServerTokens.value - previous.initialServerTokens.value;
  if (
    resource.signedCalibrationDeltas.bytes.value !== expectedByteDelta ||
    resource.signedCalibrationDeltas.serverTokens.value !== expectedTokenDelta
  ) {
    throw new Error(
      `Calibration step ${label} signed deltas fail reconciliation.`,
    );
  }
}

/** Verifies one persisted calibration step against `manifest.steps[i]`. */
function _assertCalibrationStepMatchesManifest(options: {
  resource: Readonly<Resource>;
  previous: Readonly<Resource> | undefined;
  stepSpec: Readonly<CalibrationStepSpec>;
  manifest: Readonly<CalibrationManifest>;
}): void {
  const { stepSpec, manifest } = options;
  const resource = RESOURCE_SCHEMA.parse(options.resource);
  if (
    resource.calibrationStep !== stepSpec.step ||
    resource.calibrationLabel !== stepSpec.label ||
    resource.arm !== stepSpec.arm
  ) {
    throw new Error(
      `Calibration step ${stepSpec.step} (${stepSpec.label}) identity or order mismatch.`,
    );
  }
  const expectedConfigId = getConfigIdFromCalibrationStep(stepSpec, manifest);
  if (resource.configId !== expectedConfigId) {
    throw new Error(
      `Calibration step ${stepSpec.label} configId pin mismatch.`,
    );
  }
  const expectedEnv = buildControlledEnv(stepSpec, manifest);
  if (
    canonicalizeJson(resource.wrapperArgv) !==
      canonicalizeJson(stepSpec.wrapperArgv) ||
    canonicalizeJson(resource.childArgv) !==
      canonicalizeJson(stepSpec.childArgv) ||
    canonicalizeJson(resource.orderedResources) !==
      canonicalizeJson(stepSpec.orderedResources) ||
    canonicalizeJson(resource.controlledEnv) !== canonicalizeJson(expectedEnv)
  ) {
    throw new Error(
      `Calibration step ${stepSpec.label} orderedResources, argv, or controlledEnv pin mismatch.`,
    );
  }
  _assertCalibrationDeltasMatch(resource, options.previous, stepSpec.label);
}

/**
 * Recomputes the canonical calibration hash from persisted `resources` and
 * verifies every ordered calibration step, `configId`, `orderedResources`,
 * argv, controlled environment, and signed delta against the sealed baseline
 * `manifest` before resume or L5 replay.
 *
 * @param options Persisted campaign, resources, verified manifest, and mode.
 */
export function verifyPersistedCalibration(
  options: Readonly<VerifyPersistedCalibrationOptions>,
): void {
  const { campaign, resources, manifest } = options;
  if (campaign.contractId !== manifest.commonId) {
    throw new Error(
      "Campaign contractId pin mismatch against calibration manifest.",
    );
  }
  const hasCalibrationData =
    campaign.gates.L2 === "passed" ||
    typeof campaign.calibrationId === "string" ||
    resources.length > 0;
  if (!hasCalibrationData && options.requireCompleted !== true) {
    return;
  }
  if (typeof campaign.calibrationId !== "string") {
    throw new Error(
      "Calibration identity is missing or pending for calibrated campaign.",
    );
  }
  _assertNoConflictingArmConfigIds(resources);
  if (resources.length !== manifest.steps.length) {
    throw new Error(
      `Calibration resources count mismatch: expected ${manifest.steps.length} ordered steps, got ${resources.length}.`,
    );
  }
  manifest.steps.forEach((stepSpec, index) => {
    _assertCalibrationStepMatchesManifest({
      resource: resources[index]!,
      previous: index === 0 ? undefined : resources[index - 1],
      stepSpec,
      manifest,
    });
  });
  const recomputed = getCalibrationIdFromResources(resources);
  if (recomputed !== campaign.calibrationId) {
    throw new Error(
      "Calibration ID mismatch: recomputed canonical resources hash does not match campaign.calibrationId.",
    );
  }
}

/**
 * Verifies the L2 live-gate control checks (pinned model digest, loaded
 * 131072 active context, local-only routes, disposable edit + tool call on
 * both arms, and legacy `vcc_recall` from an on-disk session).
 *
 * @param controls Measured L2 control outcomes (excluded from scored rows).
 * @param manifest Verified `CalibrationManifest`.
 */
export function verifyL2Controls(
  controls: Readonly<L2ControlVerification>,
  manifest: Readonly<CalibrationManifest>,
): void {
  if (controls.modelDigest !== manifest.expectedModelDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${manifest.expectedModelDigest}, got ${controls.modelDigest}.`,
    );
  }
  if (controls.activeContext !== manifest.expectedActiveContext) {
    throw new Error(
      `L2 active context mismatch: expected ${manifest.expectedActiveContext}, got ${controls.activeContext}.`,
    );
  }
  if (!controls.localRoutesOnly) {
    throw new Error("L2 local-only route check failed.");
  }
  if (
    controls.bareEditToolCall.editEvents < 1 ||
    controls.bareEditToolCall.callStarts < 1
  ) {
    throw new Error("L2 bare-pi disposable edit/tool call control failed.");
  }
  if (
    controls.legacyEditToolCall.editEvents < 1 ||
    controls.legacyEditToolCall.callStarts < 1
  ) {
    throw new Error(
      "L2 magpie-legacy disposable edit/tool call control failed.",
    );
  }
  if (!controls.legacyRecallVerified || !controls.legacySessionOnDisk) {
    throw new Error(
      "L2 magpie-legacy vcc_recall control requires a verified on-disk session.",
    );
  }
}

/**
 * Builds `Attempt.pairedOverheadInputs` for a scored run using the same
 * first-request measurement while keeping task bytes separate from calibration.
 *
 * @param options Scored attempt initial input, tokens, resources, and arm.
 * @returns Validated `Attempt["pairedOverheadInputs"]`.
 */
export function buildPairedOverheadInputs(options: {
  initial: Readonly<InitialInput>;
  firstPromptTokens: ObservedCount;
  calibrationResources: readonly Resource[];
  arm: Arm;
}): Attempt["pairedOverheadInputs"] {
  const targetLabel = options.arm === "bare-pi" ? "bare" : "addendum";
  const matched = options.calibrationResources.find((resource) => {
    return resource.calibrationLabel === targetLabel;
  });
  return {
    calibrationStepBytes:
      matched !== undefined
        ? { status: "observed", value: matched.resourceByteCounts.totalBytes }
        : { status: "unknown", reason: "unobserved" },
    firstPromptTokens: options.firstPromptTokens,
    taskBytes: options.initial.taskBytes,
  };
}

/** Reads optional sibling `pair-markers.json` to detect scored reservations. */
async function _hasPopulatedPairMarkers(
  canonicalOut: string,
): Promise<boolean> {
  const markersPath = join(
    dirname(canonicalOut),
    `.${basename(canonicalOut)}.magpie-runtime`,
    "pair-markers.json",
  );
  let rawText: string;
  try {
    const stats = await lstat(markersPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return true;
    }
    rawText = await readFile(markersPath, "utf8");
  } catch (error: unknown) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    return code !== "ENOENT";
  }
  try {
    const parsed = MARKERS_POPULATED_CHECK_SCHEMA.safeParse(
      JSON.parse(rawText),
    );
    if (!parsed.success) {
      return true;
    }
    return (
      (parsed.data.slotReservations?.length ?? 0) > 0 ||
      Object.keys(parsed.data.completedPairs ?? {}).length > 0 ||
      Object.keys(parsed.data.invalidGroups ?? {}).length > 0
    );
  } catch {
    return true;
  }
}

/**
 * Rejects recalibration under the machine lease once scored reservations,
 * persisted attempts, or non-pending L3-L5 gates exist so prior campaign
 * provenance and passed gates can never be overwritten or decoupled from a
 * changed calibration ID.
 *
 * @param out Private campaign evidence destination directory.
 */
export async function assertCampaignNotPopulatedForCalibration(
  out: string,
): Promise<void> {
  let existing: Awaited<ReturnType<typeof readEvidence>>;
  let canonicalOut: string;
  try {
    canonicalOut = await realpath(out);
    existing = await readEvidence(canonicalOut);
  } catch {
    return;
  }
  const hasPostL2Gate =
    existing.campaign.gates.L3 !== "pending" ||
    existing.campaign.gates.L4 !== "pending" ||
    existing.campaign.gates.L5 !== "pending";
  const hasMarkers = await _hasPopulatedPairMarkers(canonicalOut);
  if (existing.attempts.length > 0 || hasPostL2Gate || hasMarkers) {
    throw new Error(
      "Refusing to recalibrate populated campaign: scored reservations, attempts, or post-L2 gates already exist. Start a new campaign destination.",
    );
  }
}

/** Persists calibrated `resources.json` and `campaign.json` in `out`. */
export async function persistCalibrationEvidence(options: {
  out: string;
  manifest: Readonly<CalibrationManifest>;
  reconciled: Readonly<ReconciledCalibration>;
  l2Controls?: Readonly<L2ControlVerification>;
}): Promise<void> {
  const { out, manifest, reconciled, l2Controls } = options;
  await assertCampaignNotPopulatedForCalibration(out);
  const existing = await readEvidence(out);
  if (existing.campaign.contractId !== manifest.commonId) {
    throw new Error(
      "Campaign contractId does not match verified baseline commonId.",
    );
  }
  await saveEvidence({
    out,
    kind: "resources",
    value: reconciled.resources,
  });
  await saveEvidence({
    out,
    kind: "campaign",
    value: {
      ...existing.campaign,
      calibrationId: reconciled.calibrationId,
      activeContext:
        l2Controls !== undefined
          ? l2Controls.activeContext
          : existing.campaign.activeContext,
      gates: {
        ...existing.campaign.gates,
        L2:
          l2Controls !== undefined
            ? ("passed" as const)
            : existing.campaign.gates.L2,
      },
    },
  });
}
