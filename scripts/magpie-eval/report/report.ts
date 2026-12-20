import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import {
  ATTEMPT_SCHEMA,
  CAMPAIGN_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  FULL_SUMMARY_SCHEMA,
  RESOURCE_SCHEMA,
} from "../evidence/schemas.ts";
import type { Campaign, ReasonCode } from "../evidence/schemas.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import { validateAttemptChronology } from "./bootstrap.ts";
import {
  buildScheduledPairs,
  getArmConfigIds,
  partitionAttemptGroups,
  sortReasons,
} from "./pairPartition.ts";
import type {
  BuildReportOptions,
  PartialCounts,
  ResolvedScheduleReduction,
  Summary,
  TierSummary,
} from "./reportTypes.ts";
import { buildBothTierSummaries } from "./tierSummary.ts";

export type {
  ArmTierCounts,
  BuildReportOptions,
  EfficiencyMetricSummary,
  InvalidGroupRecord,
  MissingSlot,
  PairedMetricPoint,
  PairObservation,
  PartialCounts,
  Summary,
  TierEfficiency,
  TierSummary,
} from "./reportTypes.ts";

const SCOPE_NOTICE =
  "descriptive_local_subset_no_general_advantage_or_leaderboard_claim" as const;

type FinalizeSummaryOptions = {
  campaign: Readonly<Campaign>;
  resolved: Readonly<ResolvedScheduleReduction>;
  inner: TierSummary;
  outer: TierSummary;
  globalFaults: readonly ReasonCode[];
};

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

/** Builds final status, exit code, and sorted reason codes. */
function _buildSummaryVerdict(options: {
  complete: boolean;
  globalFaults: readonly ReasonCode[];
  resolved: Readonly<ResolvedScheduleReduction>;
}): {
  reasonCodes: ReasonCode[];
  status: "ok" | "incomplete" | "fault";
  exitCode: 0 | 1;
} {
  const allFaults = sortReasons([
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
  const verdict = _buildSummaryVerdict({ complete, globalFaults, resolved });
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
  return FULL_SUMMARY_SCHEMA.parse(summary);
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
    getArmConfigIds(resources);
  const partitioned = partitionAttemptGroups({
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
  const resolved = buildScheduledPairs({
    schedulePairs: schedule.pairs,
    expectedSlots,
    partitioned,
    hasScheduleMismatch: hasGlobalPinFault,
  });
  const { inner, outer } = buildBothTierSummaries(resolved.validPairs);
  return _finalizeSummary({ campaign, resolved, inner, outer, globalFaults });
}
