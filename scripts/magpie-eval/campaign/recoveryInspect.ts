import { canonicalizeJson } from "../baseline/baseline.ts";
import { verifyPersistedCalibration } from "../calibration/calibration.ts";
import {
  assertSafeEvidencePath,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import type { Attempt, Campaign, Resource } from "../evidence/schemas.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule } from "../schedule/schedule.ts";
import { assertMachineLockClearOrOwned } from "../supervisor/supervisor.ts";
import {
  assertCampaignPinsUnchanged,
  DEFAULT_REPO_ROOT,
} from "./campaignHashes.ts";
import {
  assertSettledAttemptsValid,
  promoteRecoveredGates,
  reconcileAttemptGroups,
  type RecoveredGroupMaps,
} from "./recoveryReconcile.ts";
import type {
  OwnershipRecord,
  PairMarkersFile,
  RecoverCampaignOptions,
  RecoverySnapshot,
  SlotReservation,
} from "./recoverySchemas.ts";
import {
  recoverRuntimeOwnership,
  settleUnfinishedReservations,
  writePairMarkersAtomic,
} from "./reservationStore.ts";

type PersistRecoveryOptions = {
  canonicalOut: string;
  runtimeDir: string;
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: readonly Attempt[];
  existingMarkers?: Readonly<PairMarkersFile>;
  reconciled: Readonly<RecoveredGroupMaps>;
  repoRoot: string;
};

/** Persists recovered markers, summary, and promoted campaign gates. */
async function _persistRecoveryUpdates(
  options: Readonly<PersistRecoveryOptions>,
): Promise<{ campaign: Campaign; summary: Summary }> {
  const hasMarkerState =
    options.attempts.length > 0 || options.existingMarkers !== undefined;
  const markersChanged =
    hasMarkerState &&
    canonicalizeJson(options.reconciled.nextMarkers) !==
      canonicalizeJson(options.existingMarkers ?? null);
  if (markersChanged) {
    await writePairMarkersAtomic(
      options.runtimeDir,
      options.reconciled.nextMarkers,
    );
  }
  const summary = buildReport({
    campaign: options.campaign,
    resources: options.resources,
    attempts: options.attempts,
    root: options.repoRoot,
  });
  if (markersChanged && options.attempts.length > 0) {
    await saveEvidence({
      out: options.canonicalOut,
      kind: "summary",
      value: summary,
    });
  }
  const { updated, changed } = promoteRecoveredGates({
    campaign: options.campaign,
    completedRowsByPair: options.reconciled.completedRowsByPair,
    summary,
  });
  if (changed) {
    await saveEvidence({
      out: options.canonicalOut,
      kind: "campaign",
      value: updated,
    });
  }
  return { campaign: updated, summary };
}

type LoadedRecoveryState = {
  canonicalOut: string;
  runtimeDir: string;
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  existingMarkers?: PairMarkersFile;
  ownershipRecords: OwnershipRecord[];
};

/** Loads campaign evidence, verifies lock/pins, and cleans owned scratch. */
async function _loadValidatedCampaignForRecovery(
  out: string,
  repoRoot: string,
  options: Readonly<RecoverCampaignOptions>,
): Promise<LoadedRecoveryState> {
  const { canonical: canonicalOut, exists } = await assertSafeEvidencePath(
    out,
    "campaign archive",
  );
  if (!exists) {
    throw new Error("Campaign destination does not exist; run stage first.");
  }
  await assertMachineLockClearOrOwned(options.lockPath, options.activeLock);
  const { campaign, resources, attempts } = await readEvidence(canonicalOut);
  if (campaign.gates.L1 !== "passed") {
    throw new Error("Missing gate L1 (stage); run stage before recovery.");
  }
  const manifest = await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    options.verifyRepoBaseline,
  );
  if (attempts.length > 0 && campaign.gates.L2 !== "passed") {
    throw new Error(
      "Persisted attempts require passed gate L2 (calibrate) before recovery.",
    );
  }
  verifyPersistedCalibration({ campaign, resources, manifest });
  const runtime = await recoverRuntimeOwnership({
    canonicalOut,
    runId: campaign.runId,
  });
  return { canonicalOut, ...runtime, campaign, resources, attempts };
}

/** Builds the final `RecoverySnapshot` object from reconciled state. */
function _buildRecoverySnapshot(options: {
  loaded: Readonly<LoadedRecoveryState>;
  settled: Readonly<{
    attempts: Attempt[];
    slotReservations: SlotReservation[];
  }>;
  reconciled: Readonly<RecoveredGroupMaps>;
  persisted: Readonly<{ campaign: Campaign; summary: Summary }>;
}): RecoverySnapshot {
  return {
    campaign: options.persisted.campaign,
    resources: options.loaded.resources,
    attempts: options.settled.attempts,
    completedPairGroups: options.reconciled.completedPairGroups,
    invalidGroupsByPair: options.reconciled.invalidGroupsByPair,
    slotReservations: options.settled.slotReservations,
    ownershipRecords: options.loaded.ownershipRecords,
    summary: options.persisted.summary,
    runtimeDir: options.loaded.runtimeDir,
    canonicalOut: options.loaded.canonicalOut,
  };
}

/** Settles reservations, checks attempts, reconciles groups, persists. */
async function _reconcileAndPersistRecovery(
  loaded: Readonly<LoadedRecoveryState>,
  repoRoot: string,
): Promise<RecoverySnapshot> {
  const expectedSlots = buildSchedule(loaded.campaign.contractId, {
    root: repoRoot,
  });
  const settled = await settleUnfinishedReservations({
    canonicalOut: loaded.canonicalOut,
    runtimeDir: loaded.runtimeDir,
    repoRoot,
    campaign: loaded.campaign,
    resources: loaded.resources,
    attempts: loaded.attempts,
    expectedSlots,
    existingMarkers: loaded.existingMarkers,
  });
  assertSettledAttemptsValid({
    attempts: settled.attempts,
    campaign: loaded.campaign,
    resources: loaded.resources,
    expectedSlots,
    repoRoot,
  });
  const reconciled = reconcileAttemptGroups({
    runId: loaded.campaign.runId,
    attempts: settled.attempts,
    slotReservations: settled.slotReservations,
    ownershipRecords: loaded.ownershipRecords,
    existingMarkers: loaded.existingMarkers,
  });
  const persisted = await _persistRecoveryUpdates({
    ...loaded,
    attempts: settled.attempts,
    existingMarkers: loaded.existingMarkers,
    reconciled,
    repoRoot,
  });
  return _buildRecoverySnapshot({ loaded, settled, reconciled, persisted });
}

/**
 * Validates persisted evidence, manifests, pins, lock state, and owned scratch,
 * atomically recovers any complete pair from two valid rows, preserves invalid
 * fault groups, and returns the full recovery snapshot.
 *
 * @param out Private campaign evidence archive directory.
 * @param options Optional repo root, lock path, and active lock handle.
 * @returns Full validated `RecoverySnapshot`.
 */
export async function inspectAndRecoverCampaign(
  out: string,
  options: Readonly<RecoverCampaignOptions> = {},
): Promise<RecoverySnapshot> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const loaded = await _loadValidatedCampaignForRecovery(
    out,
    repoRoot,
    options,
  );
  return _reconcileAndPersistRecovery(loaded, repoRoot);
}

/**
 * Validates persisted campaign rows, pins, counters, pair markers, and scratch
 * ownership before native work, atomically recovering completed pairs and
 * cleaning owned interrupted scratch without deleting retained evidence.
 *
 * @param out Private campaign evidence archive directory.
 * @param options Optional repo root, lock path, and active lock handle.
 * @returns Validated (and gate-updated if recovered) `Campaign`.
 */
export async function recoverCampaign(
  out: string,
  options: Readonly<RecoverCampaignOptions> = {},
): Promise<Campaign> {
  const snapshot = await inspectAndRecoverCampaign(out, options);
  return snapshot.campaign;
}
