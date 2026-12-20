import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arm } from "../barePi/barePi.ts";
import {
  cleanupOwnedScratch,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import type { Attempt, Campaign, Resource } from "../evidence/schemas.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createPinnedOllamaClient } from "../shared/ollamaClient.ts";
import { verifyPrivateSiblingStagedCache } from "../stage/stagedCache.ts";
import {
  acquireMachineLock,
  DEFAULT_MACHINE_LOCK_PATH,
} from "../supervisor/supervisor.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";
import {
  isExecutionInterrupted,
  saveOrdinaryEvidence,
} from "./campaignState/evidencePersistenceHelpers.ts";
import {
  registerSignalCleanup,
  teardownExecutionState,
} from "./campaignTeardown.ts";
import type {
  CreateExecutionStateInput,
  ExecutePairsOptions,
  ExecutionState,
} from "./campaignTypes.ts";
import { executeOnePair } from "./pairExecution.ts";
import {
  assertMachineLockClearOrOwned,
  getExpectedArmConfigsFromManifest,
  hasActualHarborVerifierExecution,
  inspectAndRecoverCampaign,
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
  writePairMarkersAtomic,
} from "./recovery.ts";
import type { OwnershipRecord, RecoverySnapshot } from "./recovery.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_LOCK_PATH = DEFAULT_MACHINE_LOCK_PATH;
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");

/** Extracts unique required arm A and arm B config IDs from `resources`. */
function _requireCalibratedArmConfigs(
  campaign: Readonly<Campaign>,
  resources: readonly Resource[],
): Record<Arm, string> {
  if (campaign.gates.L1 !== "passed") {
    throw new Error(
      "Missing gate L1 (stage); run `pnpm magpie-eval stage --inputs <dir> --out <dir>` first.",
    );
  }
  if (
    campaign.gates.L2 !== "passed" ||
    typeof campaign.calibrationId !== "string" ||
    campaign.activeContext !== 131072
  ) {
    throw new Error(
      "Missing gate L2 (calibrate); run `pnpm magpie-eval calibrate --out <dir>` first.",
    );
  }
  const armConfigs = getExpectedArmConfigsFromManifest(resources);
  const bareConfigId = armConfigs["bare-pi"];
  const legacyConfigId = armConfigs["magpie-legacy"];
  if (bareConfigId === undefined || legacyConfigId === undefined) {
    throw new Error(
      "Missing calibrated arm resources; repeat `pnpm magpie-eval calibrate --out <dir>`.",
    );
  }
  return { "bare-pi": bareConfigId, "magpie-legacy": legacyConfigId };
}

/** Checks that both L3 smoke pairs passed before allowing `phase: "run"`. */
function _assertSmokeGatesPassed(state: Readonly<ExecutionState>): void {
  const innerOk = state.completedPairGroups.has(SMOKE_INNER_PAIR_ID);
  const outerRows = state.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const outerOk =
    state.completedPairGroups.has(SMOKE_OUTER_PAIR_ID) &&
    hasActualHarborVerifierExecution(outerRows);
  if (state.campaign.gates.L3 !== "passed" || !innerOk || !outerOk) {
    throw new Error(
      "Missing gate L3 (smoke): both inner and outer smoke pairs with verified Harbor execution must pass before `run`. Run `pnpm magpie-eval smoke --out <dir>`.",
    );
  }
}

/** Rebuilds completed pair rows lookup from recovered snapshot. */
function _indexCompletedPairRows(
  snapshot: Readonly<RecoverySnapshot>,
): Map<string, Attempt[]> {
  const rowsByPair = new Map<string, Attempt[]>();
  snapshot.completedPairGroups.forEach((group, pairId) => {
    const rows = snapshot.attempts.filter((row) => {
      return row.slot.pairId === pairId && row.attemptGroup === group;
    });
    rowsByPair.set(pairId, rows);
  });
  return rowsByPair;
}

/** Returns true when `summary` verifies all 11 pairs for L4 promotion. */
function _isVerifiedFullRunSummary(
  state: Readonly<ExecutionState>,
  phase: "smoke" | "run",
  summary: Readonly<Summary>,
): boolean {
  return (
    phase === "run" &&
    !state.halted &&
    summary.complete &&
    summary.completedPairs === 11 &&
    summary.tiers.inner.validPairs === 8 &&
    summary.tiers.outer.validPairs === 3 &&
    summary.tiers.inner.armA.attempts === 8 &&
    summary.tiers.inner.armB.attempts === 8 &&
    summary.tiers.outer.armA.attempts === 3 &&
    summary.tiers.outer.armB.attempts === 3 &&
    summary.missingSlots.length === 0
  );
}

/** Awaits active signal cleanup and returns or rethrows its settled result. */
async function _awaitSignalSettlement(
  state: ExecutionState,
): Promise<Summary | undefined> {
  if (state.signalCleanupPromise !== undefined) {
    await state.signalCleanupPromise;
  }
  if (state.signalSettledSummary !== undefined) {
    return state.signalSettledSummary;
  }
  if (state.signalSettlementError !== undefined) {
    throw state.signalSettlementError;
  }
  return undefined;
}

/** Promotes campaign gate L4 when a full run verifies all 11 pairs. */
async function _promoteFullRunGateIfReady(
  state: ExecutionState,
  phase: "smoke" | "run",
  summary: Readonly<Summary>,
): Promise<void> {
  if (
    isExecutionInterrupted(state) ||
    !_isVerifiedFullRunSummary(state, phase, summary) ||
    state.campaign.gates.L4 === "passed"
  ) {
    return;
  }
  state.campaign = {
    ...state.campaign,
    gates: { ...state.campaign.gates, L4: "passed" },
  };
  await saveOrdinaryEvidence({
    state,
    record: {
      out: state.canonicalOut,
      kind: "campaign",
      value: state.campaign,
    },
  });
}

/** Verifies completion (11 valid pairs: 8 inner, 3 outer) and promotes L4. */
async function _finalizeCampaignPhase(
  state: ExecutionState,
  phase: "smoke" | "run",
): Promise<Summary> {
  const settledBefore = await _awaitSignalSettlement(state);
  if (settledBefore !== undefined) {
    return settledBefore;
  }
  const summary = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  const savedSummary = await saveOrdinaryEvidence({
    state,
    record: { out: state.canonicalOut, kind: "summary", value: summary },
  });
  if (!savedSummary || isExecutionInterrupted(state)) {
    const settledAfter = await _awaitSignalSettlement(state);
    if (settledAfter !== undefined) {
      return settledAfter;
    }
  }
  await _promoteFullRunGateIfReady(state, phase, summary);
  return (await _awaitSignalSettlement(state)) ?? summary;
}

/** Computes next global ordinal strictly above all rows and reservations. */
function _getInitialNextActualOrder(
  snapshot: Readonly<RecoverySnapshot>,
): number {
  const maxAttempt = snapshot.attempts.reduce((maxOrder, row) => {
    return Math.max(maxOrder, row.actualOrder);
  }, 0);
  const maxReserved = snapshot.slotReservations.reduce(
    (maxOrder, reservation) => {
      return Math.max(maxOrder, reservation.actualOrder);
    },
    0,
  );
  return Math.max(maxAttempt, maxReserved) + 1;
}

/** Indexes recovered ownership records and slots by key for execution state. */
function _indexStateLookups(
  snapshot: Readonly<RecoverySnapshot>,
  slots: readonly Slot[],
): {
  ownershipRecords: Map<string, OwnershipRecord>;
  slotsByKey: Map<string, Slot>;
} {
  return {
    ownershipRecords: new Map(
      snapshot.ownershipRecords.map((record) => {
        return [record.id, record] as const;
      }),
    ),
    slotsByKey: new Map(
      slots.map((slot) => {
        return [`${slot.pairId}::${slot.arm}`, slot] as const;
      }),
    ),
  };
}

/** Assembles mutable `ExecutionState` from a validated recovery snapshot. */
function _createExecutionStateFromSnapshot(
  options: Readonly<CreateExecutionStateInput>,
): ExecutionState {
  const { snapshot, execOptions } = options;
  const lookups = _indexStateLookups(snapshot, options.slots);
  return {
    campaign: snapshot.campaign,
    resources: snapshot.resources,
    attempts: [...snapshot.attempts],
    completedPairGroups: new Map(snapshot.completedPairGroups),
    completedRowsByPair: _indexCompletedPairRows(snapshot),
    invalidGroupsByPair: new Map(snapshot.invalidGroupsByPair),
    slotReservations: [...snapshot.slotReservations],
    ...lookups,
    armConfigIds: options.armConfigIds,
    runtimeDir: snapshot.runtimeDir,
    canonicalOut: snapshot.canonicalOut,
    stagedCacheDir: options.stagedCacheDir,
    repoRoot: options.repoRoot,
    lockPath: options.lockPath,
    lock: options.lock,
    upstream: options.upstream,
    ollamaClient: options.ollamaClient,
    cleanupScratch: execOptions.cleanupOwnedScratch ?? cleanupOwnedScratch,
    writePairMarkers: execOptions.writePairMarkers ?? writePairMarkersAtomic,
    saveEvidence: execOptions.saveEvidence ?? saveEvidence,
    inFlightEvidenceWrites: new Set(),
    pairMarkersWriteQueue: Promise.resolve(),
    dockerHost: execOptions.dockerHost,
    uvPythonInstallDir: execOptions.uvPythonInstallDir,
    toolPath: execOptions.toolPath,
    activeScratchDirs: new Set(),
    failedScratchDirs: new Set(),
    activeTeardowns: new Set(),
    abortController: new AbortController(),
    signalHandlingStarted: false,
    teardownFailed: false,
    lockReleased: false,
    previouslyWarm: false,
    nextActualOrder: _getInitialNextActualOrder(snapshot),
    halted: false,
  };
}

/** Recovers campaign, verifies staged cache, and assembles state under lock. */
async function _buildLockedExecutionState(
  options: Readonly<ExecutePairsOptions>,
  armConfigIds: Record<Arm, string>,
  lock: MachineLockHandle,
): Promise<ExecutionState> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const upstream = options.upstream ?? DEFAULT_UPSTREAM_URL;
  const snapshot = await inspectAndRecoverCampaign(options.out, {
    repoRoot,
    lockPath,
    activeLock: lock,
    verifyRepoBaseline: options.verifyRepoBaseline,
  });
  const stagedCacheDir =
    options.stagedCacheDir ?? join(snapshot.runtimeDir, "staged");
  await verifyPrivateSiblingStagedCache({
    stagedCacheDir,
    expectedRunId: snapshot.campaign.runId,
    canonicalOut: snapshot.canonicalOut,
  });
  const slots = buildSchedule(snapshot.campaign.contractId, { root: repoRoot });
  const ollamaClient =
    options.ollamaClient ?? (await createPinnedOllamaClient(upstream));
  return _createExecutionStateFromSnapshot({
    snapshot,
    armConfigIds,
    slots,
    stagedCacheDir,
    upstream,
    ollamaClient,
    repoRoot,
    lockPath,
    lock,
    execOptions: options,
  });
}

/** Acquires the machine lock after verifying pins, cache, and lock state. */
async function _prepareExecutionState(
  options: Readonly<ExecutePairsOptions>,
): Promise<ExecutionState> {
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const initial = await readEvidence(options.out);
  const armConfigIds = _requireCalibratedArmConfigs(
    initial.campaign,
    initial.resources,
  );
  await assertMachineLockClearOrOwned(lockPath);
  const lock = await acquireMachineLock({
    lockPath,
    runId: initial.campaign.runId,
  });
  try {
    return await _buildLockedExecutionState(options, armConfigIds, lock);
  } catch (error: unknown) {
    await lock.release().catch(() => {});
    throw error;
  }
}

/**
 * Coordinates serial pair execution for `smoke` (L3) or `run` (L4) under the
 * machine lock, recovering valid pairs, verifying residency and staged cache,
 * halting on faults, and promoting L3/L4 gates on verified completion.
 *
 * @param options Campaign `out`, phase (`"smoke"` or `"run"`), and deps.
 * @returns Schema-validated `Summary` reflecting all retained valid pairs.
 */
export async function executePairs(
  options: Readonly<ExecutePairsOptions>,
): Promise<Summary> {
  const state = await _prepareExecutionState(options);
  const unregisterSignals = registerSignalCleanup(state, options.onSignalExit);
  try {
    if (options.phase === "run") {
      _assertSmokeGatesPassed(state);
    }
    const schedule = loadScheduleManifest(state.repoRoot);
    const targetPairs =
      options.phase === "smoke" ? schedule.pairs.slice(0, 2) : schedule.pairs;
    for (const pair of targetPairs) {
      await executeOnePair({ state, pair, execOptions: options });
    }
    return await _finalizeCampaignPhase(state, options.phase);
  } finally {
    unregisterSignals();
    await teardownExecutionState(state);
  }
}
