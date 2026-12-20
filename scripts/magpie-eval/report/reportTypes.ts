import type { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import type {
  Attempt,
  Campaign,
  FULL_SUMMARY_SCHEMA,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import type { TaskId, Tier } from "../schedule/schedule.ts";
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
export type Summary = z.infer<typeof FULL_SUMMARY_SCHEMA>;

/** Intermediate partition of attempt groups into valid and invalid sets. */
export type PartitionedGroups = {
  validCandidatesByPair: Map<string, NormalizedPair[]>;
  invalidGroups: InvalidGroupRecord[];
  invalidAttempts: number;
  hasPinContamination: boolean;
};

/** Resolved scheduled pair reduction output before tier summarization. */
export type ResolvedScheduleReduction = {
  validPairs: NormalizedPair[];
  missingSlots: MissingSlot[];
  invalidGroups: InvalidGroupRecord[];
  invalidAttempts: number;
  extraFaults: ReasonCode[];
};
