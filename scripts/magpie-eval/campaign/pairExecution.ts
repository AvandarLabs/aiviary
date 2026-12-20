import type { Attempt } from "../evidence/schemas.ts";
import {
  isCompleteMeasuredRow,
  normalizePairRows,
} from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { SchedulePair } from "../schedule/schedule.ts";
import {
  isExecutionInterrupted,
  persistPairMarkers,
  recordFaultAndHalt,
  saveOrdinaryEvidence,
} from "./campaignState/evidencePersistenceHelpers.ts";
import type {
  CommitValidatedPairOptions,
  ExecutePairsOptions,
  ExecutionState,
  RunAndPersistPairArmOptions,
} from "./campaignTypes.ts";
import {
  hasActualHarborVerifierExecution,
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
} from "./recovery.ts";
import { executeOneSlot } from "./slotDispatch/slotDispatch.ts";

/** Computes next attemptGroup above any prior attempt or reservation. */
function _nextAttemptGroupForPair(
  state: Readonly<ExecutionState>,
  pairId: string,
): number {
  const maxAttempt = state.attempts.reduce((maxGroup, row) => {
    return row.slot.pairId === pairId
      ? Math.max(maxGroup, row.attemptGroup)
      : maxGroup;
  }, 0);
  const maxReserved = state.slotReservations.reduce((maxGroup, reservation) => {
    return reservation.pairId === pairId
      ? Math.max(maxGroup, reservation.attemptGroup)
      : maxGroup;
  }, 0);
  const maxInvalid = (state.invalidGroupsByPair.get(pairId) ?? []).reduce(
    (maxGroup, group) => {
      return Math.max(maxGroup, group);
    },
    0,
  );
  return Math.max(maxAttempt, maxReserved, maxInvalid) + 1;
}

/** Verifies inner smoke pair validated and recomputed before outer smoke. */
function _assertInnerSmokeValidated(state: Readonly<ExecutionState>): void {
  if (!state.completedPairGroups.has(SMOKE_INNER_PAIR_ID)) {
    throw new Error(
      "Inner smoke pair must validate before permitting outer smoke pair.",
    );
  }
  const summary = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  const hasInnerObservation = summary.tiers.inner.observations.some(
    (observation) => {
      return observation.pairId === SMOKE_INNER_PAIR_ID;
    },
  );
  if (!hasInnerObservation) {
    throw new Error(
      "Recomputed inner smoke report did not validate the first inner pair.",
    );
  }
}

/** Promotes L3 gate once both smoke pairs have verified execution. */
async function _promoteSmokeGateIfReady(state: ExecutionState): Promise<void> {
  if (isExecutionInterrupted(state)) {
    return;
  }
  const outerRows = state.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const smokeDone =
    state.completedPairGroups.has(SMOKE_INNER_PAIR_ID) &&
    state.completedPairGroups.has(SMOKE_OUTER_PAIR_ID) &&
    hasActualHarborVerifierExecution(outerRows);
  if (!smokeDone || state.campaign.gates.L3 === "passed") {
    return;
  }
  state.campaign = {
    ...state.campaign,
    gates: { ...state.campaign.gates, L3: "passed" },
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

/** Commits a validated pair marker, updates summary on smoke, promotes L3. */
async function _commitValidatedPair(
  options: Readonly<CommitValidatedPairOptions>,
): Promise<void> {
  const { state, pair, attemptGroup, pairRows, execOptions } = options;
  state.completedPairGroups.set(pair.pairId, attemptGroup);
  state.completedRowsByPair.set(pair.pairId, [...pairRows]);
  await persistPairMarkers(state);
  await execOptions.onPairCommitted?.(pair.pairId);
  if (isExecutionInterrupted(state)) {
    return;
  }
  if (pair.smoke) {
    const summary = buildReport({
      campaign: state.campaign,
      resources: state.resources,
      attempts: state.attempts,
      root: state.repoRoot,
    });
    const savedSummary = await saveOrdinaryEvidence({
      state,
      record: {
        out: state.canonicalOut,
        kind: "summary",
        value: summary,
      },
    });
    if (!savedSummary) {
      return;
    }
  }
  await _promoteSmokeGateIfReady(state);
}

/** Executes and persists one arm of a pair, halting immediately on fault. */
async function _runAndPersistPairArm(
  options: Readonly<RunAndPersistPairArmOptions>,
): Promise<void> {
  const { state, pair, arm, attemptGroup, pairRows, execOptions } = options;
  if (state.halted) {
    return;
  }
  const slot = state.slotsByKey.get(`${pair.pairId}::${arm}`);
  if (slot === undefined) {
    throw new Error(`Missing scheduled slot for ${pair.pairId} (${arm}).`);
  }
  const attempt = await executeOneSlot({
    state,
    slot,
    attemptGroup,
    execOptions,
  });
  if (attempt === undefined) {
    return;
  }
  pairRows.push(attempt);
  await execOptions.afterSlotPersisted?.(attempt);
  if (state.signalHandlingStarted) {
    return;
  }
  if (!isCompleteMeasuredRow(attempt)) {
    await recordFaultAndHalt({ state, pairId: pair.pairId, attemptGroup });
  }
}

/** Executes both ordered arms of one uncompleted pair and commits or halts. */
export async function executeOnePair(options: {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<void> {
  const { state, pair, execOptions } = options;
  if (state.halted || state.completedPairGroups.has(pair.pairId)) {
    return;
  }
  if (pair.pairId === SMOKE_OUTER_PAIR_ID) {
    _assertInnerSmokeValidated(state);
  }
  const attemptGroup = _nextAttemptGroupForPair(state, pair.pairId);
  const pairRows: Attempt[] = [];
  for (const arm of pair.arms) {
    await _runAndPersistPairArm({
      state,
      pair,
      arm,
      attemptGroup,
      pairRows,
      execOptions,
    });
  }
  if (state.halted) {
    return;
  }
  const normalized = normalizePairRows(pairRows);
  const outerVerifierOk =
    pair.pairId !== SMOKE_OUTER_PAIR_ID ||
    hasActualHarborVerifierExecution(pairRows);
  if (!normalized.ok || !outerVerifierOk) {
    await recordFaultAndHalt({ state, pairId: pair.pairId, attemptGroup });
    return;
  }
  await _commitValidatedPair({
    state,
    pair,
    attemptGroup,
    pairRows,
    execOptions,
  });
}
