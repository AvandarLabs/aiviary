import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson } from "../baseline/baseline.ts";
import type {
  Attempt,
  Campaign,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import type { SchedulePair, Slot } from "../schedule/schedule.ts";
import { compareCodeUnits } from "../shared/primitives.ts";
import { normalizePairRows } from "./bootstrap.ts";
import type { NormalizedPair } from "./bootstrap.ts";
import type {
  InvalidGroupRecord,
  MissingSlot,
  PartitionedGroups,
  ResolvedScheduleReduction,
} from "./reportTypes.ts";

type RowMatchesCampaignPinsOptions = {
  row: Readonly<Attempt>;
  campaign: Readonly<Campaign>;
  expectedSlotByKey: ReadonlyMap<string, Slot>;
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

type ClassifyAttemptGroupOptions = {
  rows: readonly Attempt[];
  campaign: Readonly<Campaign>;
  expectedSlotByKey: ReadonlyMap<string, Slot>;
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

/** Options accepted by `partitionAttemptGroups`. */
export type PartitionAttemptGroupsOptions = {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  expectedSlots: readonly Slot[];
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

/** Options accepted by `buildScheduledPairs`. */
export type BuildScheduledPairsOptions = {
  schedulePairs: readonly SchedulePair[];
  expectedSlots: readonly Slot[];
  partitioned: Readonly<PartitionedGroups>;
  hasScheduleMismatch: boolean;
};

/**
 * Deduplicates and sorts safe reason codes deterministically.
 *
 * @param codes Reason code iterable.
 * @returns Deterministically sorted unique reason codes.
 */
export function sortReasons(codes: Iterable<ReasonCode>): ReasonCode[] {
  return [...new Set(codes)].sort(compareCodeUnits);
}

/**
 * Gets expected arm `configId` pins from validated `resources`.
 *
 * @param resources Validated resource records.
 * @returns Expected config ID per arm plus conflict and missing flags.
 */
export function getArmConfigIds(resources: readonly Resource[]): {
  expectedByArm: Partial<Record<Arm, string>>;
  hasConflict: boolean;
  missingArms: boolean;
} {
  const seen: Record<Arm, Set<string>> = {
    "bare-pi": new Set(),
    "magpie-legacy": new Set(),
  };
  resources.forEach((resource) => {
    const isBareFinal =
      resource.arm === "bare-pi" &&
      (resource.calibrationLabel === "bare" ||
        resource.calibrationLabel === "arm-final");
    const isLegacyFinal =
      resource.arm === "magpie-legacy" &&
      (resource.calibrationLabel === "addendum" ||
        resource.calibrationLabel === "arm-final");
    if (isBareFinal || isLegacyFinal) {
      seen[resource.arm].add(resource.configId);
    }
  });
  const hasConflict =
    seen["bare-pi"].size > 1 || seen["magpie-legacy"].size > 1;
  const missingArms =
    seen["bare-pi"].size === 0 || seen["magpie-legacy"].size === 0;
  return {
    expectedByArm: {
      "bare-pi":
        seen["bare-pi"].size === 1 ? [...seen["bare-pi"]][0] : undefined,
      "magpie-legacy":
        seen["magpie-legacy"].size === 1
          ? [...seen["magpie-legacy"]][0]
          : undefined,
    },
    hasConflict,
    missingArms,
  };
}

/** Checks whether one row matches campaign ID, canonical slot, and config. */
function _rowMatchesCampaignPins(
  options: Readonly<RowMatchesCampaignPinsOptions>,
): boolean {
  const { row, campaign, expectedSlotByKey, expectedConfigByArm } = options;
  const expectedSlot = expectedSlotByKey.get(
    `${row.slot.pairId}::${row.slot.arm}`,
  );
  const expectedConfig = expectedConfigByArm[row.slot.arm];
  return (
    row.campaignId === campaign.runId &&
    expectedSlot !== undefined &&
    canonicalizeJson(row.slot) === canonicalizeJson(expectedSlot) &&
    expectedConfig !== undefined &&
    row.configId === expectedConfig
  );
}

/** Evaluates one attempt group against campaign pins and completeness. */
function _classifyAttemptGroup(
  options: Readonly<ClassifyAttemptGroupOptions>,
): {
  pair?: NormalizedPair;
  invalid?: InvalidGroupRecord;
  pinMismatch: boolean;
} {
  const { rows, campaign, expectedSlotByKey, expectedConfigByArm } = options;
  const first = rows[0]!;
  const pinsOk = rows.every((row) => {
    return _rowMatchesCampaignPins({
      row,
      campaign,
      expectedSlotByKey,
      expectedConfigByArm,
    });
  });
  const normalized = normalizePairRows(rows);
  if (pinsOk && normalized.ok) {
    return { pair: normalized.pair, pinMismatch: false };
  }
  const reasons = new Set<ReasonCode>(normalized.ok ? [] : normalized.reasons);
  if (!pinsOk) {
    reasons.add("pin_mismatch");
  }
  return {
    invalid: {
      pairId: first.slot.pairId,
      tier: first.slot.tier,
      task: first.slot.task,
      round: first.slot.round,
      attemptGroup: first.attemptGroup,
      reasons: sortReasons(reasons),
    },
    pinMismatch: !pinsOk,
  };
}

/** Indexes raw attempt rows by `(pairId, attemptGroup)`. */
function _groupAttemptsByPair(
  attempts: readonly Attempt[],
): Map<string, Attempt[]> {
  const grouped = new Map<string, Attempt[]>();
  attempts.forEach((row) => {
    const key = `${row.slot.pairId}::${row.attemptGroup}`;
    const bucket = grouped.get(key) ?? [];
    bucket.push(row);
    grouped.set(key, bucket);
  });
  return grouped;
}

/**
 * Groups attempts by `(pairId, attemptGroup)` into valid candidates and
 * invalid group audit records.
 *
 * @param options Attempts, campaign pins, expected slots, and arm configs.
 * @returns Partitioned valid candidates, invalid groups, and pin status.
 */
export function partitionAttemptGroups(
  options: Readonly<PartitionAttemptGroupsOptions>,
): PartitionedGroups {
  const expectedSlotByKey = new Map<string, Slot>(
    options.expectedSlots.map((slot) => {
      return [`${slot.pairId}::${slot.arm}`, slot] as const;
    }),
  );
  const grouped = _groupAttemptsByPair(options.attempts);
  const validCandidatesByPair = new Map<string, NormalizedPair[]>();
  const invalidGroups: InvalidGroupRecord[] = [];
  let invalidAttempts = 0;
  let hasPinContamination = false;
  grouped.forEach((rows) => {
    const result = _classifyAttemptGroup({
      rows,
      campaign: options.campaign,
      expectedSlotByKey,
      expectedConfigByArm: options.expectedConfigByArm,
    });
    if (result.pinMismatch) {
      hasPinContamination = true;
    }
    if (result.pair !== undefined) {
      const list = validCandidatesByPair.get(result.pair.pairId) ?? [];
      list.push(result.pair);
      validCandidatesByPair.set(result.pair.pairId, list);
    } else if (result.invalid !== undefined) {
      invalidGroups.push(result.invalid);
      invalidAttempts += rows.length;
    }
  });
  return {
    validCandidatesByPair,
    invalidGroups,
    invalidAttempts,
    hasPinContamination,
  };
}

/** Chooses the primary safe reason code explaining a missing pair. */
function _reasonForMissingPair(options: {
  pairId: string;
  hasScheduleMismatch: boolean;
  invalidGroups: readonly InvalidGroupRecord[];
}): ReasonCode {
  if (options.hasScheduleMismatch) {
    return "pin_mismatch";
  }
  const latest = options.invalidGroups
    .filter((group) => {
      return group.pairId === options.pairId;
    })
    .sort((left, right) => {
      return right.attemptGroup - left.attemptGroup;
    })[0];
  return latest?.reasons[0] ?? "pair_incomplete";
}

/** Builds missing slot records for both scheduled arms of `pairId`. */
function _missingSlotsForPair(
  expectedSlots: readonly Slot[],
  pairId: string,
  reason: ReasonCode,
): MissingSlot[] {
  return expectedSlots
    .filter((slot) => {
      return slot.pairId === pairId;
    })
    .map((slot) => {
      return {
        pairId: slot.pairId,
        tier: slot.tier,
        task: slot.task,
        round: slot.round,
        arm: slot.arm,
        order: slot.order,
        reason,
      };
    });
}

/** Converts duplicate valid groups for one pair into invalid records. */
function _duplicatesToInvalidGroups(
  duplicates: readonly NormalizedPair[],
): InvalidGroupRecord[] {
  return duplicates.map((duplicatePair) => {
    return {
      pairId: duplicatePair.pairId,
      tier: duplicatePair.tier,
      task: duplicatePair.task,
      round: duplicatePair.round,
      attemptGroup: duplicatePair.attemptGroup,
      reasons: ["pin_mismatch"],
    };
  });
}

/** Sorts invalid group records by schedule index and group number. */
function _sortInvalidGroups(
  groups: readonly InvalidGroupRecord[],
  schedulePairs: readonly SchedulePair[],
): InvalidGroupRecord[] {
  const orderByPair = new Map<string, number>(
    schedulePairs.map((pair, index) => {
      return [pair.pairId, index] as const;
    }),
  );
  return [...groups].sort((left, right) => {
    const leftIdx = orderByPair.get(left.pairId) ?? 999;
    const rightIdx = orderByPair.get(right.pairId) ?? 999;
    return leftIdx !== rightIdx
      ? leftIdx - rightIdx
      : left.attemptGroup - right.attemptGroup;
  });
}

/**
 * Builds scheduled pair reduction in order, rejecting duplicate valid groups
 * and recording missing slots for incomplete or faulted pairs.
 *
 * @param options Schedule pairs, expected slots, partitioned groups, and flag.
 * @returns Resolved valid pairs, missing slots, invalid groups, and faults.
 */
export function buildScheduledPairs(
  options: Readonly<BuildScheduledPairsOptions>,
): ResolvedScheduleReduction {
  const { schedulePairs, expectedSlots, partitioned, hasScheduleMismatch } =
    options;
  const validPairs: NormalizedPair[] = [];
  const missingSlots: MissingSlot[] = [];
  const invalidGroups = [...partitioned.invalidGroups];
  const extraFaults: ReasonCode[] = [];
  let invalidAttempts = partitioned.invalidAttempts;
  schedulePairs.forEach((pair) => {
    const candidates = partitioned.validCandidatesByPair.get(pair.pairId) ?? [];
    if (candidates.length === 1 && !hasScheduleMismatch) {
      validPairs.push(candidates[0]!);
      return;
    }
    if (candidates.length > 1) {
      extraFaults.push("pin_mismatch");
      invalidGroups.push(..._duplicatesToInvalidGroups(candidates));
      invalidAttempts += candidates.length * 2;
      missingSlots.push(
        ..._missingSlotsForPair(expectedSlots, pair.pairId, "pin_mismatch"),
      );
      return;
    }
    const reason = _reasonForMissingPair({
      pairId: pair.pairId,
      hasScheduleMismatch,
      invalidGroups,
    });
    missingSlots.push(
      ..._missingSlotsForPair(expectedSlots, pair.pairId, reason),
    );
  });
  return {
    validPairs,
    missingSlots,
    invalidGroups: _sortInvalidGroups(invalidGroups, schedulePairs),
    invalidAttempts,
    extraFaults,
  };
}
