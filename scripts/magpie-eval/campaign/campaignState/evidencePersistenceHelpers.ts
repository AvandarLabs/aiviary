import { canonicalizeJson, sha256Hex } from "../../baseline/baseline.ts";
import type { SaveEvidenceOptions } from "../../evidence/evidence.ts";
import { buildReport } from "../../report/report.ts";
import type { Summary } from "../../report/report.ts";
import type { ExecutionState } from "../campaignTypes.ts";
import type { PairMarkersFile } from "../recovery.ts";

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

/**
 * Serializes `pair-markers.json` writes so concurrent ownership, reservation,
 * and teardown updates never reorder on disk. Called across `campaignState`,
 * `pairExecution`, `innerSlot`, `outerSlot`, `slotDispatch`, and
 * `campaignTeardown`.
 *
 * @param state Live campaign execution state.
 */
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

/**
 * Reports whether signal handling, abort, or lock release has started so
 * ordinary dispatch and persistence stop before signal teardown runs. Called
 * by `campaignFinalize`, `pairExecution`, `slotDispatch`, and `campaignState`.
 *
 * @param state Live campaign execution state.
 * @returns `true` once interruption or lock release has begun.
 */
export function isExecutionInterrupted(
  state: Readonly<ExecutionState>,
): boolean {
  return (
    state.signalHandlingStarted ||
    state.abortController.signal.aborted ||
    state.lockReleased
  );
}

/**
 * Tracks an ordinary (non-signal) evidence write in `inFlightEvidenceWrites`
 * and skips it once interruption or lock release starts. Called by
 * `campaignFinalize`, `pairExecution`, and `campaignState`.
 *
 * @param options Execution state, evidence record, and optional post-save hook.
 * @returns `true` when the write ran and completed; `false` when skipped.
 */
export function saveOrdinaryEvidence(
  options: Readonly<{
    state: ExecutionState;
    record: Readonly<SaveEvidenceOptions>;
    onSaved?: () => void;
  }>,
): Promise<boolean> {
  const { state, record, onSaved } = options;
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

/**
 * Awaits every already-admitted ordinary evidence write before signal teardown
 * publishes its settled summary or releases the lock. Called by
 * `runActiveTeardownsAndRelease` in `campaignTeardown`.
 *
 * @param state Live campaign execution state.
 */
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

/**
 * Records an invalidated attempt group for `pairId` in ascending order inside
 * `state.invalidGroupsByPair`. Used by `recordFaultAndHalt` and
 * `campaignState`.
 *
 * @param options Execution state, pair ID, and invalidated attempt group.
 */
export function recordInvalidGroup(
  options: Readonly<{
    state: ExecutionState;
    pairId: string;
    attemptGroup: number;
  }>,
): void {
  const { state, pairId, attemptGroup } = options;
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

/**
 * Persists an evidence record via the signal-settlement path or tracked
 * ordinary path. Used by `publishPartialFaultSummary` and `campaignState`.
 *
 * @param options Execution state, record, signal flag, and post-save hook.
 * @returns `true` iff the record was written.
 */
export async function persistEvidenceRecord(
  options: Readonly<{
    state: ExecutionState;
    record: Readonly<SaveEvidenceOptions>;
    allowDuringSignal: boolean;
    onSaved?: () => void;
  }>,
): Promise<boolean> {
  const { state, record, allowDuringSignal, onSaved } = options;
  if (allowDuringSignal) {
    if (state.lockReleased) {
      return false;
    }
    await state.saveEvidence(record);
    onSaved?.();
    return true;
  }
  return saveOrdinaryEvidence({ state, record, onSaved });
}

/**
 * Builds and persists the partial summary for a halted campaign. Used by
 * `recordFaultAndHalt` and `settleInFlightAsFault`.
 *
 * @param options Execution state and whether signal-path writes are permitted.
 * @returns Schema-validated partial `Summary`.
 */
export async function publishPartialFaultSummary(
  options: Readonly<{
    state: ExecutionState;
    allowDuringSignal: boolean;
  }>,
): Promise<Summary> {
  const { state, allowDuringSignal } = options;
  const partial = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  await persistEvidenceRecord({
    state,
    record: { out: state.canonicalOut, kind: "summary", value: partial },
    allowDuringSignal,
  });
  return partial;
}

/**
 * Halts campaign execution after a pair-level fault, persisting the
 * invalidated attempt group in `pair-markers.json` and writing a partial
 * summary. Called by `executeOnePair` in `pairExecution`.
 *
 * @param options Execution state, pair ID, attempt group, and signal flag.
 * @returns Persisted partial `Summary`.
 */
export async function recordFaultAndHalt(
  options: Readonly<{
    state: ExecutionState;
    pairId: string;
    attemptGroup: number;
    allowDuringSignal?: boolean;
  }>,
): Promise<Summary> {
  const { state, pairId, attemptGroup } = options;
  state.halted = true;
  recordInvalidGroup({ state, pairId, attemptGroup });
  await persistPairMarkers(state);
  return publishPartialFaultSummary({
    state,
    allowDuringSignal: options.allowDuringSignal === true,
  });
}
