import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import {
  ATTEMPT_SCHEMA,
  CAMPAIGN_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  RESOURCE_SCHEMA,
  SUMMARY_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Campaign,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { SchedulePair, Slot, TaskId, Tier } from "../schedule/schedule.ts";
import {
  computeTierBootstrap,
  normalizePairRows,
  validateAttemptChronology,
} from "./bootstrap.ts";
import type { Interval, NormalizedPair, OmittedInterval } from "./bootstrap.ts";

/** Options accepted by `buildReport`. */
export type BuildReportOptions = {
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: readonly Attempt[];
  root?: string;
};

/** Single jointly-solved pair's raw metric comparison. */
export type PairedMetricPoint = {
  pairId: string;
  task: TaskId;
  round: 1 | 2;
  a: number;
  b: number;
  deltaBMinusA: number;
  magnitude: number;
};

/** Efficiency summary for one metric across jointly solved pairs only. */
export type EfficiencyMetricSummary = {
  available: boolean;
  unit: "ms" | "calls" | "tokens";
  meanA: number | null;
  meanB: number | null;
  meanDeltaBMinusA: number | null;
  magnitude: number | null;
  relativeChangePct: number | null;
  pairs: PairedMetricPoint[];
};

/** Per-arm pass, timeout, failure, and coverage totals within one tier. */
export type ArmTierCounts = {
  arm: Arm;
  timedPasses: number;
  attempts: number;
  passRatePp: number | null;
  timeouts: number;
  successAfterTimeout: number;
  guardAborts: number;
  measuredFailures: number;
  coverageComplete: number;
};

/** Per-pair raw observation preserved in schedule order. */
export type PairObservation = {
  pairId: string;
  task: TaskId;
  digest: string;
  round: 1 | 2;
  pairOrder: "AB" | "BA";
  attemptGroup: number;
  aTimedPass: boolean;
  bTimedPass: boolean;
  aSuccessAfterTimeout: boolean;
  bSuccessAfterTimeout: boolean;
  aTimeout: boolean;
  bTimeout: boolean;
  aGuardAbort: boolean;
  bGuardAbort: boolean;
  jointSolve: boolean;
  raw: {
    wallMs: [number, number];
    requestedCalls: [number, number];
    outputTokens: [number, number];
    firstPromptTokens: [number, number];
  };
};

/** Joint-solve efficiency statistics for one tier. */
export type TierEfficiency = {
  available: boolean;
  jointCount: number;
  contributingTasks: number;
  wallMs: EfficiencyMetricSummary;
  requestedCalls: EfficiencyMetricSummary;
  outputTokens: EfficiencyMetricSummary;
};

/** Separate per-tier report block (`inner` or `outer`). */
export type TierSummary = {
  tier: Tier;
  expectedPairs: 8 | 3;
  expectedAttemptsPerArm: 8 | 3;
  validPairs: number;
  armA: ArmTierCounts;
  armB: ArmTierCounts;
  paired: {
    wins: number;
    losses: number;
    both: number;
    neither: number;
    deltaPp: number | null;
  };
  efficiency: TierEfficiency;
  observations: PairObservation[];
  intervals: Interval[];
  omittedIntervals: OmittedInterval[];
};

/** Uncompleted scheduled slot reported when a campaign is partial/faulted. */
export type MissingSlot = {
  pairId: string;
  tier: Tier;
  task: TaskId;
  round: 1 | 2;
  arm: Arm;
  order: number;
  reason: ReasonCode;
};

/** Excluded invalid attempt group preserved for fault auditability. */
export type InvalidGroupRecord = {
  pairId: string;
  tier: Tier;
  task: TaskId;
  round: 1 | 2;
  attemptGroup: number;
  reasons: ReasonCode[];
};

/** Aggregate partial pair and attempt counts across both tiers. */
export type PartialCounts = {
  validPairs: number;
  expectedPairs: 11;
  innerValidPairs: number;
  innerExpectedPairs: 8;
  outerValidPairs: number;
  outerExpectedPairs: 3;
  validAttempts: number;
  invalidAttempts: number;
};

/** Complete deterministic summary derived solely from validated records. */
export type Summary = {
  schemaVersion: 1;
  runId: string;
  contractId: string;
  scheduleId: string;
  complete: boolean;
  completedPairs: number;
  expectedPairs: 11;
  summarySha256: string;
  reasonCodes: ReasonCode[];
  status: "ok" | "incomplete" | "fault";
  exitCode: 0 | 1;
  missingSlots: MissingSlot[];
  invalidGroups: InvalidGroupRecord[];
  partialCounts: PartialCounts;
  tiers: {
    inner: TierSummary;
    outer: TierSummary;
  };
  descriptiveOnly: true;
  scopeNotice: "descriptive_local_subset_no_general_advantage_or_leaderboard_claim";
};

const SCOPE_NOTICE =
  "descriptive_local_subset_no_general_advantage_or_leaderboard_claim" as const;

/** Normalizes IEEE-754 negative zero to positive zero. */
function _cleanZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Sorts strings by UTF-16 code units deterministically. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Deduplicates and sorts safe reason codes deterministically. */
function _sortReasons(codes: Iterable<ReasonCode>): ReasonCode[] {
  return [...new Set(codes)].sort(_compareCodeUnits);
}

/** Resolves expected arm `configId` pins from validated `resources`. */
function _resolveArmConfigIds(resources: readonly Resource[]): {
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

type RowMatchesCampaignPinsOptions = {
  row: Readonly<Attempt>;
  campaign: Readonly<Campaign>;
  expectedSlotByKey: ReadonlyMap<string, Slot>;
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

/** Checks whether one row matches campaign ID, canonical slot, and config. */
function _rowMatchesCampaignPins(
  options: Readonly<RowMatchesCampaignPinsOptions>,
): boolean {
  const { row, campaign, expectedSlotByKey, expectedConfigByArm } = options;
  if (row.campaignId !== campaign.runId) {
    return false;
  }
  const slotKey = `${row.slot.pairId}::${row.slot.arm}`;
  const expectedSlot = expectedSlotByKey.get(slotKey);
  if (
    expectedSlot === undefined ||
    canonicalizeJson(row.slot) !== canonicalizeJson(expectedSlot)
  ) {
    return false;
  }
  const expectedConfig = expectedConfigByArm[row.slot.arm];
  if (expectedConfig === undefined || row.configId !== expectedConfig) {
    return false;
  }
  return true;
}

type PartitionedGroups = {
  validCandidatesByPair: Map<string, NormalizedPair[]>;
  invalidGroups: InvalidGroupRecord[];
  invalidAttempts: number;
  hasPinContamination: boolean;
};

type ClassifyAttemptGroupOptions = {
  rows: readonly Attempt[];
  campaign: Readonly<Campaign>;
  expectedSlotByKey: ReadonlyMap<string, Slot>;
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

/** Evaluates one attempt group against campaign pins and pair completeness. */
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
      reasons: _sortReasons(reasons),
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

type PartitionAttemptGroupsOptions = {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  expectedSlots: readonly Slot[];
  expectedConfigByArm: Readonly<Partial<Record<Arm, string>>>;
};

/** Groups attempts by `(pairId, attemptGroup)` into valid vs invalid. */
function _partitionAttemptGroups(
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

/** Chooses the primary safe reason code explaining a missing scheduled pair. */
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

type ResolvedScheduleReduction = {
  validPairs: NormalizedPair[];
  missingSlots: MissingSlot[];
  invalidGroups: InvalidGroupRecord[];
  invalidAttempts: number;
  extraFaults: ReasonCode[];
};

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

type ResolveScheduledPairsOptions = {
  schedulePairs: readonly SchedulePair[];
  expectedSlots: readonly Slot[];
  partitioned: Readonly<PartitionedGroups>;
  hasScheduleMismatch: boolean;
};

/** Resolves scheduled pairs in order, rejecting duplicate valid groups. */
function _resolveScheduledPairs(
  options: Readonly<ResolveScheduledPairsOptions>,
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
    if (leftIdx !== rightIdx) {
      return leftIdx - rightIdx;
    }
    return left.attemptGroup - right.attemptGroup;
  });
}

/** Computes one arm's counts within a tier from its validated pairs. */
function _buildArmTierCounts(
  arm: Arm,
  pairs: readonly NormalizedPair[],
): ArmTierCounts {
  const attempts = pairs.length;
  const timedPasses = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aTimedPass : pair.bTimedPass;
  }).length;
  const timeouts = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aTimeout : pair.bTimeout;
  }).length;
  const successAfterTimeout = pairs.filter((pair) => {
    return arm === "bare-pi"
      ? pair.aSuccessAfterTimeout
      : pair.bSuccessAfterTimeout;
  }).length;
  const guardAborts = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aGuardAbort : pair.bGuardAbort;
  }).length;
  return {
    arm,
    timedPasses,
    attempts,
    passRatePp:
      attempts === 0 ? null : _cleanZero((timedPasses / attempts) * 100),
    timeouts,
    successAfterTimeout,
    guardAborts,
    measuredFailures: attempts - timedPasses,
    coverageComplete: attempts,
  };
}

/** Returns an empty unavailable efficiency metric summary for `unit`. */
function _unavailableEfficiencyMetric(
  unit: "ms" | "calls" | "tokens",
): EfficiencyMetricSummary {
  return {
    available: false,
    unit,
    meanA: null,
    meanB: null,
    meanDeltaBMinusA: null,
    magnitude: null,
    relativeChangePct: null,
    pairs: [],
  };
}

/** Computes arithmetic mean of a non-empty numeric list, normalizing `-0`. */
function _mean(values: readonly number[]): number {
  const total = values.reduce((sum, item) => {
    return sum + item;
  }, 0);
  return _cleanZero(total / values.length);
}

/** Maps one joint pair into a `PairedMetricPoint` for a chosen metric. */
function _toMetricPoint(
  pair: Readonly<NormalizedPair>,
  pickA: (pair: Readonly<NormalizedPair>) => number,
  pickB: (pair: Readonly<NormalizedPair>) => number,
): PairedMetricPoint {
  const a = pickA(pair);
  const b = pickB(pair);
  const delta = _cleanZero(b - a);
  return {
    pairId: pair.pairId,
    task: pair.task,
    round: pair.round,
    a,
    b,
    deltaBMinusA: delta,
    magnitude: _cleanZero(Math.abs(delta)),
  };
}

type BuildEfficiencyMetricOptions = {
  jointPairs: readonly NormalizedPair[];
  unit: "ms" | "calls" | "tokens";
  pickA: (pair: Readonly<NormalizedPair>) => number;
  pickB: (pair: Readonly<NormalizedPair>) => number;
};

/** Computes paired efficiency summary for one metric on joint solves. */
function _buildEfficiencyMetric(
  options: Readonly<BuildEfficiencyMetricOptions>,
): EfficiencyMetricSummary {
  const { jointPairs, unit, pickA, pickB } = options;
  if (jointPairs.length === 0) {
    return _unavailableEfficiencyMetric(unit);
  }
  const points = jointPairs.map((pair) => {
    return _toMetricPoint(pair, pickA, pickB);
  });
  const meanA = _mean(
    points.map((item) => {
      return item.a;
    }),
  );
  const meanB = _mean(
    points.map((item) => {
      return item.b;
    }),
  );
  const meanDelta = _cleanZero(meanB - meanA);
  return {
    available: true,
    unit,
    meanA,
    meanB,
    meanDeltaBMinusA: meanDelta,
    magnitude: _cleanZero(Math.abs(meanDelta)),
    relativeChangePct: meanA > 0 ? _cleanZero((meanDelta / meanA) * 100) : null,
    pairs: points,
  };
}

/** Converts a `NormalizedPair` into a sanitized `PairObservation`. */
function _pairToObservation(pair: Readonly<NormalizedPair>): PairObservation {
  return {
    pairId: pair.pairId,
    task: pair.task,
    digest: pair.digest,
    round: pair.round,
    pairOrder: pair.pairOrder,
    attemptGroup: pair.attemptGroup,
    aTimedPass: pair.aTimedPass,
    bTimedPass: pair.bTimedPass,
    aSuccessAfterTimeout: pair.aSuccessAfterTimeout,
    bSuccessAfterTimeout: pair.bSuccessAfterTimeout,
    aTimeout: pair.aTimeout,
    bTimeout: pair.bTimeout,
    aGuardAbort: pair.aGuardAbort,
    bGuardAbort: pair.bGuardAbort,
    jointSolve: pair.jointSolve,
    raw: {
      wallMs: [pair.wallMsA, pair.wallMsB],
      requestedCalls: [pair.requestedCallsA, pair.requestedCallsB],
      outputTokens: [pair.outputTokensA, pair.outputTokensB],
      firstPromptTokens: [pair.firstPromptTokensA, pair.firstPromptTokensB],
    },
  };
}

/** Computes joint-solve efficiency block for one tier. */
function _buildTierEfficiency(
  jointPairs: readonly NormalizedPair[],
): TierEfficiency {
  const contributingTasks = new Set(
    jointPairs.map((pair) => {
      return pair.task;
    }),
  ).size;
  return {
    available: jointPairs.length > 0,
    jointCount: jointPairs.length,
    contributingTasks,
    wallMs: _buildEfficiencyMetric({
      jointPairs,
      unit: "ms",
      pickA: (pair) => {
        return pair.wallMsA;
      },
      pickB: (pair) => {
        return pair.wallMsB;
      },
    }),
    requestedCalls: _buildEfficiencyMetric({
      jointPairs,
      unit: "calls",
      pickA: (pair) => {
        return pair.requestedCallsA;
      },
      pickB: (pair) => {
        return pair.requestedCallsB;
      },
    }),
    outputTokens: _buildEfficiencyMetric({
      jointPairs,
      unit: "tokens",
      pickA: (pair) => {
        return pair.outputTokensA;
      },
      pickB: (pair) => {
        return pair.outputTokensB;
      },
    }),
  };
}

/** Computes paired win/loss/both/neither counts and `B - A` pp delta. */
function _buildPairedOutcomeCounts(
  pairs: readonly NormalizedPair[],
  aPasses: number,
  bPasses: number,
): TierSummary["paired"] {
  const both = pairs.filter((pair) => {
    return pair.aTimedPass && pair.bTimedPass;
  }).length;
  const wins = pairs.filter((pair) => {
    return !pair.aTimedPass && pair.bTimedPass;
  }).length;
  const losses = pairs.filter((pair) => {
    return pair.aTimedPass && !pair.bTimedPass;
  }).length;
  const deltaPp =
    pairs.length === 0
      ? null
      : _cleanZero(((bPasses - aPasses) / pairs.length) * 100);
  return {
    wins,
    losses,
    both,
    neither: pairs.length - both - wins - losses,
    deltaPp,
  };
}

/** Builds the complete per-tier report block (`inner` or `outer`). */
function _buildTierSummary(
  tier: Tier,
  pairs: readonly NormalizedPair[],
): TierSummary {
  const expectedPairs: 8 | 3 = tier === "inner" ? 8 : 3;
  const armA = _buildArmTierCounts("bare-pi", pairs);
  const armB = _buildArmTierCounts("magpie-legacy", pairs);
  const jointPairs = pairs.filter((pair) => {
    return pair.jointSolve;
  });
  const { intervals, omittedIntervals } = computeTierBootstrap(tier, pairs);
  return {
    tier,
    expectedPairs,
    expectedAttemptsPerArm: expectedPairs,
    validPairs: pairs.length,
    armA,
    armB,
    paired: _buildPairedOutcomeCounts(
      pairs,
      armA.timedPasses,
      armB.timedPasses,
    ),
    efficiency: _buildTierEfficiency(jointPairs),
    observations: pairs.map(_pairToObservation),
    intervals,
    omittedIntervals,
  };
}

/** Builds aggregate partial counts for `Summary.partialCounts`. */
function _buildPartialCounts(
  resolved: Readonly<ResolvedScheduleReduction>,
  inner: Readonly<TierSummary>,
  outer: Readonly<TierSummary>,
): PartialCounts {
  return {
    validPairs: resolved.validPairs.length,
    expectedPairs: 11,
    innerValidPairs: inner.validPairs,
    innerExpectedPairs: 8,
    outerValidPairs: outer.validPairs,
    outerExpectedPairs: 3,
    validAttempts: resolved.validPairs.length * 2,
    invalidAttempts: resolved.invalidAttempts,
  };
}

/** Resolves final status, exit code, and sorted reason codes. */
function _resolveSummaryVerdict(options: {
  complete: boolean;
  globalFaults: readonly ReasonCode[];
  resolved: Readonly<ResolvedScheduleReduction>;
}): {
  reasonCodes: ReasonCode[];
  status: "ok" | "incomplete" | "fault";
  exitCode: 0 | 1;
} {
  const allFaults = _sortReasons([
    ...options.globalFaults,
    ...options.resolved.extraFaults,
    ...options.resolved.missingSlots.map((slot) => {
      return slot.reason;
    }),
    ...options.resolved.invalidGroups.flatMap((group) => {
      return group.reasons;
    }),
  ]);
  const reasonCodes: ReasonCode[] = options.complete
    ? ["ok"]
    : allFaults.length > 0
      ? allFaults
      : ["pair_incomplete"];
  const hasInfraFault = reasonCodes.some((code) => {
    return code !== "ok" && code !== "pair_incomplete";
  });
  return {
    reasonCodes,
    status: options.complete ? "ok" : hasInfraFault ? "fault" : "incomplete",
    exitCode: options.complete ? 0 : 1,
  };
}

type FinalizeSummaryOptions = {
  campaign: Readonly<Campaign>;
  resolved: Readonly<ResolvedScheduleReduction>;
  inner: TierSummary;
  outer: TierSummary;
  globalFaults: readonly ReasonCode[];
};

/** Finalizes status, reason codes, and deterministic `summarySha256`. */
function _finalizeSummary(options: Readonly<FinalizeSummaryOptions>): Summary {
  const { campaign, resolved, inner, outer, globalFaults } = options;
  const complete =
    globalFaults.length === 0 &&
    resolved.extraFaults.length === 0 &&
    resolved.missingSlots.length === 0 &&
    resolved.validPairs.length === 11 &&
    inner.validPairs === 8 &&
    outer.validPairs === 3;
  const verdict = _resolveSummaryVerdict({ complete, globalFaults, resolved });
  const body = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId: campaign.runId,
    contractId: campaign.contractId,
    scheduleId: campaign.scheduleId,
    complete,
    completedPairs: resolved.validPairs.length,
    expectedPairs: 11 as const,
    ...verdict,
    missingSlots: resolved.missingSlots,
    invalidGroups: resolved.invalidGroups,
    partialCounts: _buildPartialCounts(resolved, inner, outer),
    tiers: { inner, outer },
    descriptiveOnly: true as const,
    scopeNotice: SCOPE_NOTICE,
  };
  const summary: Summary = {
    ...body,
    summarySha256: sha256Hex(canonicalizeJson(body)),
  };
  return SUMMARY_SCHEMA.parse(summary) as Summary;
}

/** Builds both per-tier summary blocks from resolved valid pairs. */
function _buildBothTierSummaries(validPairs: readonly NormalizedPair[]): {
  inner: TierSummary;
  outer: TierSummary;
} {
  return {
    inner: _buildTierSummary(
      "inner",
      validPairs.filter((pair) => {
        return pair.tier === "inner";
      }),
    ),
    outer: _buildTierSummary(
      "outer",
      validPairs.filter((pair) => {
        return pair.tier === "outer";
      }),
    ),
  };
}

/**
 * Reduces validated campaign, resource, and attempt records into a
 * deterministic per-tier paired summary with joint-solve-only efficiency and
 * clustered bootstrap uncertainty. Infrastructure, pin, duplicate, order, or
 * missing-slot faults yield partial counts, missing slots, and nonzero status.
 *
 * @param options Validated campaign, resources, attempts, and optional root.
 * @returns Deterministic schema-validated `Summary`.
 */
export function buildReport(options: Readonly<BuildReportOptions>): Summary {
  const campaign = CAMPAIGN_SCHEMA.parse(options.campaign);
  const resources = options.resources.map((item) => {
    return RESOURCE_SCHEMA.parse(item);
  });
  const attempts = options.attempts.map((item) => {
    return ATTEMPT_SCHEMA.parse(item);
  });
  const schedule = loadScheduleManifest(options.root);
  const expectedSlots = buildSchedule(campaign.contractId, {
    root: options.root,
  });
  const hasScheduleMismatch = campaign.scheduleId !== schedule.scheduleId;
  const chronology = validateAttemptChronology({
    attempts,
    schedulePairs: schedule.pairs,
  });
  const { expectedByArm, hasConflict, missingArms } =
    _resolveArmConfigIds(resources);
  const partitioned = _partitionAttemptGroups({
    attempts,
    campaign,
    expectedSlots,
    expectedConfigByArm: expectedByArm,
  });
  const hasGlobalPinFault =
    hasScheduleMismatch ||
    hasConflict ||
    (missingArms && attempts.length > 0) ||
    !chronology.ok;
  const globalFaults: ReasonCode[] =
    hasGlobalPinFault || partitioned.hasPinContamination
      ? ["pin_mismatch"]
      : [];
  const resolved = _resolveScheduledPairs({
    schedulePairs: schedule.pairs,
    expectedSlots,
    partitioned,
    hasScheduleMismatch: hasGlobalPinFault,
  });
  const { inner, outer } = _buildBothTierSummaries(resolved.validPairs);
  return _finalizeSummary({ campaign, resolved, inner, outer, globalFaults });
}
