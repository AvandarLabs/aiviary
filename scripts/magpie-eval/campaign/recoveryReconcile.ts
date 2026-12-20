import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import type { Attempt, Campaign, Resource } from "../evidence/schemas.ts";
import {
  normalizePairRows,
  validateAttemptChronology,
} from "../report/bootstrap.ts";
import type { Summary } from "../report/report.ts";
import { loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { getExpectedArmConfigsFromManifest } from "./campaignHashes.ts";
import {
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
  type OwnershipRecord,
  type PairMarkersFile,
  type SlotReservation,
} from "./recoverySchemas.ts";

/** Result of reconciling persisted attempts into valid and invalid groups. */
export type RecoveredGroupMaps = {
  completedPairGroups: Map<string, number>;
  completedRowsByPair: Map<string, Attempt[]>;
  invalidGroupsByPair: Map<string, number[]>;
  nextMarkers: PairMarkersFile;
};

/**
 * Checks whether two outer attempt rows prove actual Harbor verifier execution
 * (complete grade, nonzero collected tests, numeric reward, native trial ID).
 *
 * @param rows Pair of outer attempt rows (`bare-pi` and `magpie-legacy`).
 * @returns `true` iff both rows have verified Harbor verifier execution.
 */
export function hasActualHarborVerifierExecution(
  rows: readonly Attempt[],
): boolean {
  if (rows.length !== 2) {
    return false;
  }
  const arms = new Set(
    rows.map((row) => {
      return row.slot.arm;
    }),
  );
  if (!arms.has("bare-pi") || !arms.has("magpie-legacy")) {
    return false;
  }
  return rows.every((row) => {
    return (
      row.slot.tier === "outer" &&
      row.valid &&
      row.grade.complete &&
      row.grade.reward !== null &&
      row.grade.nativeGradeOrTrialId !== null &&
      row.grade.collected.status === "observed" &&
      row.grade.collected.value > 0 &&
      row.grade.verifierStatus !== "missing" &&
      row.grade.verifierStatus !== "skipped" &&
      row.grade.verifierStatus !== "error"
    );
  });
}

/** Computes a deterministic pair SHA-256 binding two validated rows. */
function _hashPairRows(rows: readonly Attempt[]): string {
  const ordered = [...rows].sort((left, right) => {
    return left.slot.arm.localeCompare(right.slot.arm);
  });
  return sha256Hex(canonicalizeJson(ordered));
}

type AssertPersistedAttemptPinsOptions = {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  expectedSlots: readonly Slot[];
};

/** Asserts every persisted row matches campaign, schedule, and config pins. */
function _assertPersistedAttemptPins(
  options: Readonly<AssertPersistedAttemptPinsOptions>,
): void {
  const armConfigs = getExpectedArmConfigsFromManifest(options.resources);
  if (options.attempts.length === 0) {
    return;
  }
  const slotByKey = new Map<string, Slot>(
    options.expectedSlots.map((slot) => {
      return [`${slot.pairId}::${slot.arm}`, slot] as const;
    }),
  );
  if (
    armConfigs["bare-pi"] === undefined ||
    armConfigs["magpie-legacy"] === undefined
  ) {
    throw new Error(
      "Missing required calibrated arm configId pins in resources.",
    );
  }
  options.attempts.forEach((row) => {
    if (row.campaignId !== options.campaign.runId) {
      throw new Error("Persisted attempt campaignId pin mismatch.");
    }
    const expected = slotByKey.get(`${row.slot.pairId}::${row.slot.arm}`);
    if (
      expected === undefined ||
      canonicalizeJson(row.slot) !== canonicalizeJson(expected)
    ) {
      throw new Error(
        `Persisted attempt slot/budget pin mismatch for ${row.slot.pairId}.`,
      );
    }
    const expectedConfig = armConfigs[row.slot.arm];
    if (expectedConfig === undefined || row.configId !== expectedConfig) {
      throw new Error(
        `Persisted attempt configId pin mismatch for ${row.slot.arm}.`,
      );
    }
  });
}

/** Validates pins and global chronological order across settled attempts. */
export function assertSettledAttemptsValid(options: {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  expectedSlots: readonly Slot[];
  repoRoot: string;
}): void {
  const schedule = loadScheduleManifest(options.repoRoot);
  _assertPersistedAttemptPins({
    attempts: options.attempts,
    campaign: options.campaign,
    resources: options.resources,
    expectedSlots: options.expectedSlots,
  });
  const chronology = validateAttemptChronology({
    attempts: options.attempts,
    schedulePairs: schedule.pairs,
  });
  if (!chronology.ok) {
    throw new Error(
      `Campaign chronological execution order invalid: ${chronology.reason}`,
    );
  }
}

/** Verifies previously persisted pair markers still match `attempts.jsonl`. */
function _assertExistingMarkersIntact(
  existingMarkers: Readonly<PairMarkersFile> | undefined,
  completedMarkers: Readonly<PairMarkersFile["completedPairs"]>,
): void {
  if (existingMarkers === undefined) {
    return;
  }
  Object.entries(existingMarkers.completedPairs).forEach(([pairId, marker]) => {
    const actual = completedMarkers[pairId];
    if (
      actual === undefined ||
      actual.attemptGroup !== marker.attemptGroup ||
      actual.pairSha256 !== marker.pairSha256
    ) {
      throw new Error(
        `Pair marker mismatch for ${pairId}; retained evidence drifted.`,
      );
    }
  });
}

/** Buckets attempts by `(pairId, attemptGroup)` for deterministic recovery. */
function _groupAttemptsByPairAndGroup(
  attempts: readonly Attempt[],
): Map<string, Attempt[]> {
  const grouped = new Map<string, Attempt[]>();
  attempts.forEach((row) => {
    const key = `${row.slot.pairId}::${row.attemptGroup}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  });
  return grouped;
}

/** Appends an invalid group number for `pairId`, keeping the list sorted. */
function _recordInvalidGroup(
  invalidGroupsByPair: Map<string, number[]>,
  pairId: string,
  group: number,
): void {
  const updatedGroups = [
    ...(invalidGroupsByPair.get(pairId) ?? []),
    group,
  ].sort((left, right) => {
    return left - right;
  });
  invalidGroupsByPair.set(pairId, updatedGroups);
}

/** Assembles the next durable `PairMarkersFile` payload. */
function _buildNextPairMarkers(options: {
  runId: string;
  completedPairs: PairMarkersFile["completedPairs"];
  invalidGroupsByPair: ReadonlyMap<string, number[]>;
  slotReservations: readonly SlotReservation[];
  ownershipRecords: readonly OwnershipRecord[];
}): PairMarkersFile {
  return {
    schemaVersion: 1,
    runId: options.runId,
    completedPairs: options.completedPairs,
    invalidGroups: Object.fromEntries(options.invalidGroupsByPair.entries()),
    ...(options.slotReservations.length > 0
      ? { slotReservations: [...options.slotReservations] }
      : {}),
    ...(options.ownershipRecords.length > 0
      ? { ownershipRecords: [...options.ownershipRecords] }
      : {}),
  };
}

/** Groups persisted attempts and reconciles valid vs invalid groups. */
export function reconcileAttemptGroups(options: {
  runId: string;
  attempts: readonly Attempt[];
  slotReservations: readonly SlotReservation[];
  ownershipRecords: readonly OwnershipRecord[];
  existingMarkers?: Readonly<PairMarkersFile>;
}): RecoveredGroupMaps {
  const grouped = _groupAttemptsByPairAndGroup(options.attempts);
  const completedPairGroups = new Map<string, number>();
  const completedRowsByPair = new Map<string, Attempt[]>();
  const invalidGroupsByPair = new Map<string, number[]>();
  const completedMarkers: PairMarkersFile["completedPairs"] = {};
  grouped.forEach((rows) => {
    const { pairId } = rows[0]!.slot;
    const group = rows[0]!.attemptGroup;
    const outerVerifierOk =
      pairId !== SMOKE_OUTER_PAIR_ID || hasActualHarborVerifierExecution(rows);
    if (normalizePairRows(rows).ok && outerVerifierOk) {
      if (completedPairGroups.has(pairId)) {
        throw new Error(`Duplicate valid attempt groups for pair ${pairId}.`);
      }
      completedPairGroups.set(pairId, group);
      completedRowsByPair.set(pairId, rows);
      completedMarkers[pairId] = {
        attemptGroup: group,
        pairSha256: _hashPairRows(rows),
      };
      return;
    }
    _recordInvalidGroup(invalidGroupsByPair, pairId, group);
  });
  _assertExistingMarkersIntact(options.existingMarkers, completedMarkers);
  return {
    completedPairGroups,
    completedRowsByPair,
    invalidGroupsByPair,
    nextMarkers: _buildNextPairMarkers({
      runId: options.runId,
      completedPairs: completedMarkers,
      invalidGroupsByPair,
      slotReservations: options.slotReservations,
      ownershipRecords: options.ownershipRecords,
    }),
  };
}

/** Promotes L3/L4 gates when recovered pairs prove gate completion. */
export function promoteRecoveredGates(options: {
  campaign: Readonly<Campaign>;
  completedRowsByPair: ReadonlyMap<string, Attempt[]>;
  summary: Readonly<Summary>;
}): { updated: Campaign; changed: boolean } {
  const innerSmokeDone = options.completedRowsByPair.has(SMOKE_INNER_PAIR_ID);
  const outerSmokeRows =
    options.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const outerSmokeVerified = hasActualHarborVerifierExecution(outerSmokeRows);
  const nextL3 =
    innerSmokeDone && outerSmokeVerified ? "passed" : options.campaign.gates.L3;
  const fullVerified =
    options.summary.complete &&
    options.summary.completedPairs === 11 &&
    options.summary.tiers.inner.validPairs === 8 &&
    options.summary.tiers.outer.validPairs === 3;
  const nextL4 = fullVerified ? "passed" : options.campaign.gates.L4;
  const changed =
    nextL3 !== options.campaign.gates.L3 ||
    nextL4 !== options.campaign.gates.L4;
  return {
    updated: {
      ...options.campaign,
      gates: { ...options.campaign.gates, L3: nextL3, L4: nextL4 },
    },
    changed,
  };
}
