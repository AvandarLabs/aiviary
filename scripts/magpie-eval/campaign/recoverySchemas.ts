import { z } from "zod";
import {
  OBSERVED_EXECUTION_PHASE_SCHEMA,
  REASON_CODE_SCHEMA,
  RUN_ID_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Campaign,
  ObservedExecutionPhase,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import type { Summary } from "../report/report.ts";
import { ARM_SCHEMA, PAIR_ID_SCHEMA } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";

/** Pair ID of the mandatory L3 inner smoke pair. */
export const SMOKE_INNER_PAIR_ID = "inner-r1-01-inclusive-date-filter" as const;

/** Pair ID of the mandatory L3 outer smoke pair. */
export const SMOKE_OUTER_PAIR_ID =
  "outer-r1-01-constraints-scheduling" as const;

const SHA256_SCHEMA = z.string().regex(/^[0-9a-f]{64}$/);
const DIGEST_SCHEMA = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const SAFE_RESOURCE_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UTC_ISO_SCHEMA = z
  .string()
  .regex(
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/,
  );

/** Schema for durable pre-dispatch slot reservations. */
export const SLOT_RESERVATION_SCHEMA = z.strictObject({
  pairId: PAIR_ID_SCHEMA,
  arm: ARM_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  actualOrder: z.number().int().min(1).max(1000),
  configId: SHA256_SCHEMA,
  reservedAtUtc: UTC_ISO_SCHEMA,
  status: z.enum(["reserved", "settled", "faulted"]),
  faultCode: REASON_CODE_SCHEMA.optional(),
  fixtureOrInstructionHash: DIGEST_SCHEMA.optional(),
  verifierHash: DIGEST_SCHEMA.optional(),
  taskBytes: z.number().int().min(1).max(1_048_576).optional(),
  lastObservedPhase: OBSERVED_EXECUTION_PHASE_SCHEMA.optional(),
  observedWarmState: z.enum(["warm", "reloaded"]).optional(),
  observedReloaded: z.boolean().optional(),
});

/** Schema for durable scratch/container ownership records. */
export const OWNERSHIP_RECORD_SCHEMA = z.strictObject({
  id: z.string().regex(SAFE_RESOURCE_TOKEN_RE),
  kind: z.enum(["scratch_dir", "compose_stack", "native_process"]),
  pairId: PAIR_ID_SCHEMA,
  arm: ARM_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  actualOrder: z.number().int().min(1).max(1000),
  status: z.enum(["active", "cleanup_failed"]),
  faultCode: REASON_CODE_SCHEMA.optional(),
  scratchName: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  composeProject: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  containerId: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  teardownUncertain: z.boolean(),
});

/** Schema for the atomic `pair-markers.json` file. */
export const PAIR_MARKERS_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  completedPairs: z.record(
    z.string().min(1),
    z.strictObject({
      attemptGroup: z.number().int().min(1).max(1000),
      pairSha256: SHA256_SCHEMA,
    }),
  ),
  invalidGroups: z.record(
    z.string().min(1),
    z.array(z.number().int().min(1).max(1000)).max(256),
  ),
  slotReservations: z.array(SLOT_RESERVATION_SCHEMA).max(1000).optional(),
  ownershipRecords: z.array(OWNERSHIP_RECORD_SCHEMA).max(256).optional(),
});

/** Per-campaign source SHA-256 hashes (separate from immutable arm hashes). */
export type CampaignSourceHashes = NonNullable<Campaign["sourceHashes"]>;

/** Durable pre-dispatch slot reservation stored in `pair-markers.json`. */
export type SlotReservation = z.infer<typeof SLOT_RESERVATION_SCHEMA>;

/** Durable scratch/container ownership record retained until cleanup. */
export type OwnershipRecord = z.infer<typeof OWNERSHIP_RECORD_SCHEMA>;

/** Durable atomic pair completion and invalid-group marker file format. */
export type PairMarkersFile = z.infer<typeof PAIR_MARKERS_SCHEMA>;

/** Known immutable task metadata preserved on generic dispatch fault rows. */
export type KnownTaskMetadata = {
  fixtureOrInstructionHash: string;
  verifierHash: string;
  taskBytes: number;
};

/** Observed model residency state captured before slot dispatch. */
export type ObservedResidencyInfo = {
  warmState: "warm" | "reloaded";
  reloaded: boolean;
};

/** Options for building a sanitized fault `Attempt` from a reservation. */
export type BuildFaultAttemptOptions = {
  campaignId: string;
  slot: Readonly<Slot>;
  reservation: Readonly<SlotReservation>;
  resources: readonly Resource[];
  faultCode: ReasonCode;
  additionalFaultCodes?: readonly ReasonCode[];
  taskMetadata?: Readonly<KnownTaskMetadata>;
  lastObservedPhase?: ObservedExecutionPhase;
  observedResidency?: Readonly<ObservedResidencyInfo>;
};

/** Options accepted by `recoverCampaign` and `inspectAndRecoverCampaign`. */
export type RecoverCampaignOptions = {
  repoRoot?: string;
  lockPath?: string;
  activeLock?: Readonly<MachineLockHandle>;
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
};

/** Full validated state returned by `inspectAndRecoverCampaign`. */
export type RecoverySnapshot = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  completedPairGroups: Map<string, number>;
  invalidGroupsByPair: Map<string, number[]>;
  slotReservations: SlotReservation[];
  ownershipRecords: OwnershipRecord[];
  summary: Summary;
  runtimeDir: string;
  canonicalOut: string;
};
