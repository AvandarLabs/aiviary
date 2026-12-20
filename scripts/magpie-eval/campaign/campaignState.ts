import { basename } from "node:path";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import type { SaveEvidenceOptions } from "../evidence/evidence.ts";
import type {
  Attempt,
  ObservedExecutionPhase,
  ReasonCode,
} from "../evidence/schemas.ts";
import { isCompleteMeasuredRow } from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import type { ActiveSlotTeardown, ExecutionState } from "./campaignTypes.ts";
import {
  buildFaultAttemptFromReservation,
  extractSafeAttemptFaults,
  getKnownTaskMetadataFromInputs,
} from "./recovery.ts";
import type {
  KnownTaskMetadata,
  ObservedResidencyInfo,
  PairMarkersFile,
  SlotReservation,
} from "./recovery.ts";

/** Builds a `PairMarkersFile` payload from current execution state. */
export function buildPairMarkersFromState(
  state: Readonly<ExecutionState>,
): PairMarkersFile {
  const completedPairs: PairMarkersFile["completedPairs"] = {};
  state.completedPairGroups.forEach((attemptGroup, pairId) => {
    const rows = state.completedRowsByPair.get(pairId) ?? [];
    const ordered = [...rows].sort((left, right) => {
      return left.slot.arm.localeCompare(right.slot.arm);
    });
    completedPairs[pairId] = {
      attemptGroup,
      pairSha256: sha256Hex(canonicalizeJson(ordered)),
    };
  });
  return {
    schemaVersion: 1,
    runId: state.campaign.runId,
    completedPairs,
    invalidGroups: Object.fromEntries(state.invalidGroupsByPair.entries()),
    ...(state.slotReservations.length > 0
      ? { slotReservations: [...state.slotReservations] }
      : {}),
    ...(state.ownershipRecords.size > 0
      ? { ownershipRecords: [...state.ownershipRecords.values()] }
      : {}),
  };
}

/** Serializes `pair-markers.json` writes, building snapshots from live state. */
export function persistPairMarkers(state: ExecutionState): Promise<void> {
  const runWrite = (): Promise<void> => {
    if (state.lockReleased) {
      return Promise.resolve();
    }
    return state.writePairMarkers(
      state.runtimeDir,
      buildPairMarkersFromState(state),
    );
  };
  const writePromise = state.pairMarkersWriteQueue.then(runWrite, runWrite);
  state.pairMarkersWriteQueue = writePromise.catch(() => {});
  return writePromise;
}

/** Wraps a teardown callback so concurrent or repeat calls share one run. */
export function memoizeTeardown(
  teardown: ActiveSlotTeardown,
): ActiveSlotTeardown {
  let pending: Promise<void> | undefined;
  return () => {
    if (pending === undefined) {
      pending = teardown();
    }
    return pending;
  };
}

/** Invokes all collected teardown unregisters safely. */
export function releaseTeardownUnregisters(
  unregisters: ReadonlyArray<() => void>,
): void {
  unregisters.forEach((unregister) => {
    unregister();
  });
}

/** Records the latest observed execution phase on the active reservation. */
export function setInFlightPhase(
  state: ExecutionState,
  phase: ObservedExecutionPhase,
): void {
  if (state.inFlightReservation !== undefined) {
    state.inFlightReservation.lastObservedPhase = phase;
  }
}

/** Returns true once signal handling, abort, or lock release has begun. */
export function isExecutionInterrupted(
  state: Readonly<ExecutionState>,
): boolean {
  return (
    state.signalHandlingStarted ||
    state.abortController.signal.aborted ||
    state.lockReleased
  );
}

/** Tracks an ordinary evidence write, skipping if interrupted or unlocked. */
export function saveOrdinaryEvidence(
  state: ExecutionState,
  record: Readonly<SaveEvidenceOptions>,
  onSaved?: () => void,
): Promise<boolean> {
  if (isExecutionInterrupted(state)) {
    return Promise.resolve(false);
  }
  let writePromise: Promise<void>;
  try {
    writePromise = Promise.resolve(state.saveEvidence(record));
  } catch (error: unknown) {
    return Promise.reject(error);
  }
  const operation = writePromise.then(() => {
    onSaved?.();
    return true;
  });
  const tracked = operation.then(
    () => {},
    () => {},
  );
  state.inFlightEvidenceWrites.add(tracked);
  const cleanup = (): void => {
    state.inFlightEvidenceWrites.delete(tracked);
  };
  tracked.then(cleanup, cleanup);
  return operation;
}

/** Awaits already-admitted ordinary evidence writes until all settle. */
export async function drainInFlightEvidenceWrites(
  state: ExecutionState,
): Promise<void> {
  const writes = [...state.inFlightEvidenceWrites];
  if (writes.length === 0) {
    return;
  }
  await Promise.allSettled(writes);
  if (state.inFlightEvidenceWrites.size > 0) {
    await drainInFlightEvidenceWrites(state);
  }
}

/** Records an attempt group as invalid for `pairId` in ascending order. */
function _recordInvalidGroup(
  state: ExecutionState,
  pairId: string,
  attemptGroup: number,
): void {
  const existing = state.invalidGroupsByPair.get(pairId) ?? [];
  if (!existing.includes(attemptGroup)) {
    state.invalidGroupsByPair.set(
      pairId,
      [...existing, attemptGroup].sort((left, right) => {
        return left - right;
      }),
    );
  }
}

/** Saves an evidence record via signal-settlement or tracked ordinary path. */
async function _persistEvidenceRecord(options: {
  state: ExecutionState;
  record: Readonly<SaveEvidenceOptions>;
  allowDuringSignal: boolean;
  onSaved?: () => void;
}): Promise<boolean> {
  const { state, record, allowDuringSignal, onSaved } = options;
  if (allowDuringSignal) {
    if (state.lockReleased) {
      return false;
    }
    await state.saveEvidence(record);
    onSaved?.();
    return true;
  }
  return saveOrdinaryEvidence(state, record, onSaved);
}

/** Builds and persists the partial summary for a halted campaign. */
async function _publishPartialFaultSummary(
  state: ExecutionState,
  allowDuringSignal: boolean,
): Promise<Summary> {
  const partial = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  await _persistEvidenceRecord({
    state,
    record: { out: state.canonicalOut, kind: "summary", value: partial },
    allowDuringSignal,
  });
  return partial;
}

/** Records an invalidated attempt group, markers, and partial summary. */
export async function recordFaultAndHalt(
  state: ExecutionState,
  pairId: string,
  attemptGroup: number,
  options: Readonly<{ allowDuringSignal?: boolean }> = {},
): Promise<Summary> {
  state.halted = true;
  _recordInvalidGroup(state, pairId, attemptGroup);
  await persistPairMarkers(state);
  return _publishPartialFaultSummary(state, options.allowDuringSignal === true);
}

/** Builds one durable `SlotReservation` payload before dispatch. */
function _buildSlotReservation(options: {
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
  configId: string;
  observedResidency: Readonly<ObservedResidencyInfo>;
  taskMetadata?: Readonly<KnownTaskMetadata>;
}): SlotReservation {
  return {
    pairId: options.slot.pairId,
    arm: options.slot.arm,
    attemptGroup: options.attemptGroup,
    actualOrder: options.actualOrder,
    configId: options.configId,
    reservedAtUtc: new Date().toISOString(),
    status: "reserved",
    lastObservedPhase: "pre_launch",
    observedWarmState: options.observedResidency.warmState,
    observedReloaded: options.observedResidency.reloaded,
    ...(options.taskMetadata !== undefined
      ? {
          fixtureOrInstructionHash:
            options.taskMetadata.fixtureOrInstructionHash,
          verifierHash: options.taskMetadata.verifierHash,
          taskBytes: options.taskMetadata.taskBytes,
        }
      : {}),
  };
}

/** Durably reserves a slot group and global ordinal before dispatch. */
export async function reserveSlotDurably(
  state: ExecutionState,
  slot: Readonly<Slot>,
  attemptGroup: number,
  observedResidency: Readonly<ObservedResidencyInfo>,
): Promise<SlotReservation | undefined> {
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const taskMetadata = await getKnownTaskMetadataFromInputs({
    slot,
    repoRoot: state.repoRoot,
    stagedCacheDir: state.stagedCacheDir,
  });
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const actualOrder = state.nextActualOrder;
  state.nextActualOrder += 1;
  const reservation = _buildSlotReservation({
    slot,
    attemptGroup,
    actualOrder,
    configId: state.armConfigIds[slot.arm],
    observedResidency,
    taskMetadata,
  });
  state.slotReservations.push(reservation);
  state.inFlightReservation = {
    reservation,
    slot,
    settled: false,
    taskMetadata,
    lastObservedPhase: "pre_launch",
    observedResidency: { ...observedResidency },
  };
  await persistPairMarkers(state);
  return reservation;
}

/** Updates one durable slot reservation's status in memory. */
function _updateReservationStatus(
  state: ExecutionState,
  actualOrder: number,
  status: "settled" | "faulted",
  faultCode?: ReasonCode,
): void {
  state.slotReservations = state.slotReservations.map((entry) => {
    if (entry.actualOrder !== actualOrder) {
      return entry;
    }
    return {
      ...entry,
      status,
      ...(faultCode !== undefined ? { faultCode } : {}),
    };
  });
}

/** Applies a persisted fault attempt to in-memory state and reservation. */
function _applyInFlightFaultRow(
  state: ExecutionState,
  active: NonNullable<ExecutionState["inFlightReservation"]>,
  faultRow: Readonly<Attempt>,
  faultCode: ReasonCode,
): void {
  state.halted = true;
  active.settled = true;
  state.attempts.push(faultRow);
  _updateReservationStatus(
    state,
    active.reservation.actualOrder,
    "faulted",
    faultCode,
  );
  _recordInvalidGroup(
    state,
    active.reservation.pairId,
    active.reservation.attemptGroup,
  );
}

/** Atomically settles an in-flight reservation with a sanitized attempt row. */
export async function settleSlotWithAttempt(
  state: ExecutionState,
  reservation: Readonly<SlotReservation>,
  attempt: Readonly<Attempt>,
): Promise<void> {
  if (isExecutionInterrupted(state)) {
    return;
  }
  const complete = isCompleteMeasuredRow(attempt);
  let markerPersist: Promise<void> | undefined;
  const saved = await saveOrdinaryEvidence(
    state,
    {
      out: state.canonicalOut,
      kind: "attempt",
      value: attempt,
    },
    () => {
      if (state.inFlightReservation !== undefined) {
        state.inFlightReservation.settled = true;
      }
      state.attempts.push(attempt);
      _updateReservationStatus(
        state,
        reservation.actualOrder,
        complete ? "settled" : "faulted",
        complete ? undefined : extractSafeAttemptFaults(attempt)[0],
      );
      markerPersist = persistPairMarkers(state);
    },
  );
  if (saved && markerPersist !== undefined) {
    await markerPersist;
  }
}

/** Builds the typed fault attempt row for the active in-flight slot. */
function _buildInFlightFaultAttempt(
  state: Readonly<ExecutionState>,
  active: Readonly<NonNullable<ExecutionState["inFlightReservation"]>>,
  faultCode: ReasonCode,
  additionalFaultCodes?: readonly ReasonCode[],
): Attempt {
  return buildFaultAttemptFromReservation({
    campaignId: state.campaign.runId,
    slot: active.slot,
    reservation: active.reservation,
    resources: state.resources,
    faultCode,
    additionalFaultCodes,
    taskMetadata: active.taskMetadata,
    lastObservedPhase: active.lastObservedPhase,
    observedResidency: active.observedResidency,
  });
}

/** Atomically settles an unfinished in-flight reservation as a typed fault. */
export async function settleInFlightAsFault(
  state: ExecutionState,
  faultCode: ReasonCode,
  additionalFaultCodes?: readonly ReasonCode[],
  options: Readonly<{ allowDuringSignal?: boolean }> = {},
): Promise<Summary | undefined> {
  const active = state.inFlightReservation;
  const allowDuringSignal = options.allowDuringSignal === true;
  if (active === undefined || active.settled || state.lockReleased) {
    return undefined;
  }
  if (!allowDuringSignal && isExecutionInterrupted(state)) {
    return undefined;
  }
  const faultRow = _buildInFlightFaultAttempt(
    state,
    active,
    faultCode,
    additionalFaultCodes,
  );
  let markerPersist: Promise<void> | undefined;
  const saved = await _persistEvidenceRecord({
    state,
    record: { out: state.canonicalOut, kind: "attempt", value: faultRow },
    allowDuringSignal,
    onSaved: () => {
      _applyInFlightFaultRow(state, active, faultRow, faultCode);
      if (!allowDuringSignal) {
        markerPersist = persistPairMarkers(state);
      }
    },
  });
  if (!saved) {
    return undefined;
  }
  await (markerPersist ?? persistPairMarkers(state));
  return _publishPartialFaultSummary(state, allowDuringSignal);
}

/** Records active scratch ownership in memory and returns its record ID. */
export function trackActiveScratchOwnership(options: {
  state: ExecutionState;
  scratchDir: string;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
}): string {
  const scratchName = basename(options.scratchDir);
  const scratchOwnerId = `scratch-${scratchName}`;
  options.state.activeScratchDirs.add(options.scratchDir);
  options.state.ownershipRecords.set(scratchOwnerId, {
    id: scratchOwnerId,
    kind: "scratch_dir",
    pairId: options.slot.pairId,
    arm: options.slot.arm,
    attemptGroup: options.attemptGroup,
    actualOrder: options.actualOrder,
    status: "active",
    scratchName,
    teardownUncertain: false,
  });
  return scratchOwnerId;
}

/** Removes scratch ownership only after confirmed cleanup; halts on failure. */
export async function cleanupScratchConfirmingOwnership(options: {
  state: ExecutionState;
  scratchDir: string;
  scratchOwnerId: string;
  suppressThrow: boolean;
}): Promise<void> {
  const { state, scratchDir, scratchOwnerId, suppressThrow } = options;
  try {
    await state.cleanupScratch({
      scratchDir,
      runId: state.campaign.runId,
      out: state.canonicalOut,
    });
    state.activeScratchDirs.delete(scratchDir);
    state.ownershipRecords.delete(scratchOwnerId);
    await persistPairMarkers(state).catch(() => {});
  } catch {
    state.failedScratchDirs.add(scratchDir);
    state.halted = true;
    const existing = state.ownershipRecords.get(scratchOwnerId);
    if (existing !== undefined) {
      state.ownershipRecords.set(scratchOwnerId, {
        ...existing,
        status: "cleanup_failed",
        faultCode: "process_error",
        teardownUncertain: false,
      });
    }
    await persistPairMarkers(state).catch(() => {});
    if (!suppressThrow) {
      throw createBoundaryFaultError({
        faultCode: "process_error",
        resourceId: "campaign-scratch:cleanup",
        retryHint:
          "Inspect scratch directory permissions and retry campaign recovery.",
      });
    }
  }
}
