import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import type { InnerFixtureId } from "../fixtures/fixtures.ts";

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PAIR_ID_RE = /^(inner|outer)-r[12]-0[1-4]-[a-z0-9-]+$/;

/** Per-slot agent wall-time ceiling in seconds for inner tasks. */
export const INNER_AGENT_SECONDS = 300 as const;

/** Per-slot verifier ceiling in seconds for inner tasks. */
export const INNER_VERIFIER_SECONDS = 60 as const;

/** Independent container build ceiling in seconds for outer tasks. */
export const OUTER_BUILD_LIMIT_SECONDS = 600 as const;

/** Combined serial agent wall-time budget across all 22 M2 slots. */
export const TOTAL_AGENT_SECONDS = 10800 as const;

/** Fixed local model specifier enforced on every scheduled slot. */
export const SCHEDULE_MODEL =
  `${BARE_PI_LOCKED_MODEL.provider}/${BARE_PI_LOCKED_MODEL.id}` as const;

/** Canonical clock policy string bound into every scheduled slot. */
export const SCHEDULE_CLOCK = "UTC" as const;

/** Canonical runtime identifier string bound into every scheduled slot. */
export const SCHEDULE_RUNTIME =
  "node-26.15.0-linux-pnpm-10.30.3-pi-1.8.0" as const;

/** Phases explicitly excluded from per-slot and combined agent ceilings. */
export const EXCLUDED_FROM_AGENT_CEILING = [
  "staging",
  "model-warm-up",
  "calibration",
  "verifier",
  "drain",
  "cleanup",
] as const;

/** Fixed ordered Terminal-Bench 2.1 outer tasks and Harbor content digests. */
export const OUTER_TASKS = [
  {
    id: "constraints-scheduling",
    harborRef: "terminal-bench/constraints-scheduling",
    digest:
      "sha256:91dd6f87e1ee508328d5aafbd99a6bd1ccc47bc22671b4aaa4060bda492deb53",
    agentSeconds: 1200,
    verifierSeconds: 1200,
    buildLimitSeconds: 600,
  },
  {
    id: "log-summary-date-ranges",
    harborRef: "terminal-bench/log-summary-date-ranges",
    digest:
      "sha256:27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6",
    agentSeconds: 900,
    verifierSeconds: 900,
    buildLimitSeconds: 600,
  },
  {
    id: "multi-source-data-merger",
    harborRef: "terminal-bench/multi-source-data-merger",
    digest:
      "sha256:70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49",
    agentSeconds: 900,
    verifierSeconds: 900,
    buildLimitSeconds: 600,
  },
] as const;

/** Ordered allowlist of outer Terminal-Bench task IDs. */
export const OUTER_TASK_IDS = [
  "constraints-scheduling",
  "log-summary-date-ranges",
  "multi-source-data-merger",
] as const;

/** Strict schema for evaluation tier identifiers. */
export const TIER_SCHEMA = z.enum(["inner", "outer"]);

/** Strict schema for allowlisted inner and outer task identifiers. */
export const TASK_ID_SCHEMA = z.enum([...INNER_FIXTURE_IDS, ...OUTER_TASK_IDS]);

/** Strict schema for evaluation arm identifiers. */
export const ARM_SCHEMA = z.enum(["bare-pi", "magpie-legacy"]);

/** Strict schema for a canonical pair identifier. */
export const PAIR_ID_SCHEMA = z.string().regex(PAIR_ID_RE);

/** Strict schema for evaluation round numbers (`1` or `2`). */
export const ROUND_SCHEMA = z.union([z.literal(1), z.literal(2)]);

/** Strict schema for counterbalanced arm ordering (`AB` or `BA`). */
export const PAIR_ORDER_SCHEMA = z.enum(["AB", "BA"]);

/** Strict schema for 1-based canonical slot execution order (`1..22`). */
export const SLOT_ORDER_SCHEMA = z.number().int().min(1).max(22);

/** Strict schema for a 64-character lowercase hex SHA-256 string. */
export const SHA256_SCHEMA = z.string().regex(SHA256_RE);

const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

const SLOT_BASE_FIELDS = {
  commonId: SHA256_SCHEMA,
  digest: DIGEST_SCHEMA,
  round: ROUND_SCHEMA,
  pairId: PAIR_ID_SCHEMA,
  pairOrder: PAIR_ORDER_SCHEMA,
  arm: ARM_SCHEMA,
  order: SLOT_ORDER_SCHEMA,
  agentSeconds: z.union([z.literal(300), z.literal(900), z.literal(1200)]),
  verifierSeconds: z.union([z.literal(60), z.literal(900), z.literal(1200)]),
  model: z.literal(SCHEDULE_MODEL),
  clock: z.literal(SCHEDULE_CLOCK),
  runtime: z.literal(SCHEDULE_RUNTIME),
  smoke: z.boolean(),
};

/** Strict schema for one scheduled slot, discriminated on `tier`. */
export const SLOT_SCHEMA = z.discriminatedUnion("tier", [
  z.strictObject({
    ...SLOT_BASE_FIELDS,
    tier: z.literal("inner"),
    task: z.enum(INNER_FIXTURE_IDS),
  }),
  z.strictObject({
    ...SLOT_BASE_FIELDS,
    tier: z.literal("outer"),
    task: z.enum(OUTER_TASK_IDS),
  }),
]);

const OUTER_TASK_ENTRY_SCHEMA = z.strictObject({
  id: z.enum(OUTER_TASK_IDS),
  harborRef: z.string().regex(/^terminal-bench\/[a-z0-9-]+$/),
  digest: DIGEST_SCHEMA,
  agentSeconds: z.union([z.literal(900), z.literal(1200)]),
  verifierSeconds: z.union([z.literal(900), z.literal(1200)]),
  buildLimitSeconds: z.literal(OUTER_BUILD_LIMIT_SECONDS),
});

/** Strict schema for `evals/magpie/outer/tasks.v1.json`. */
export const OUTER_TASKS_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  dataset: z.literal("terminal-bench-2.1"),
  namespace: z.literal("terminal-bench"),
  buildLimitSeconds: z.literal(OUTER_BUILD_LIMIT_SECONDS),
  tasks: z.array(OUTER_TASK_ENTRY_SCHEMA).length(3),
});

/** Strict schema for one counterbalanced pair entry in `schedule.v1.json`. */
export const SCHEDULE_PAIR_SCHEMA = z.strictObject({
  pairId: z.string().regex(PAIR_ID_RE),
  tier: TIER_SCHEMA,
  task: TASK_ID_SCHEMA,
  digest: DIGEST_SCHEMA,
  round: z.union([z.literal(1), z.literal(2)]),
  pairOrder: PAIR_ORDER_SCHEMA,
  arms: z.tuple([ARM_SCHEMA, ARM_SCHEMA]),
  agentSeconds: z.union([z.literal(300), z.literal(900), z.literal(1200)]),
  verifierSeconds: z.union([z.literal(60), z.literal(900), z.literal(1200)]),
  smoke: z.boolean(),
});

/** Strict schema for `evals/magpie/schedule.v1.json`. */
export const SCHEDULE_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  scheduleId: SHA256_SCHEMA,
  model: z.literal(SCHEDULE_MODEL),
  clock: z.literal(SCHEDULE_CLOCK),
  runtime: z.literal(SCHEDULE_RUNTIME),
  excludedFromAgentCeiling: z.array(z.string().min(1)).length(6),
  smokePairIds: z.tuple([
    z.literal("inner-r1-01-inclusive-date-filter"),
    z.literal("outer-r1-01-constraints-scheduling"),
  ]),
  totals: z.strictObject({
    innerSlots: z.literal(16),
    outerSlots: z.literal(6),
    totalSlots: z.literal(22),
    innerAgentSeconds: z.literal(4800),
    outerAgentSeconds: z.literal(6000),
    totalAgentSeconds: z.literal(TOTAL_AGENT_SECONDS),
  }),
  pairs: z.array(SCHEDULE_PAIR_SCHEMA).length(11),
});

/** Schema for reading inner `taskDigest` values from `fixtures.v1.json`. */
export const INNER_DIGESTS_SCHEMA = z.looseObject({
  fixtures: z.record(
    z.enum(INNER_FIXTURE_IDS),
    z.looseObject({ taskDigest: SHA256_SCHEMA }),
  ),
});

/** Evaluation tier union (`"inner"` or `"outer"`). */
export type Tier = z.infer<typeof TIER_SCHEMA>;

/** Allowlisted task ID union across both tiers. */
export type TaskId = z.infer<typeof TASK_ID_SCHEMA>;

/** Single scheduled execution slot produced by `buildSchedule`. */
export type Slot = z.infer<typeof SLOT_SCHEMA>;

/** Single counterbalanced pair entry inside `schedule.v1.json`. */
export type SchedulePair = z.infer<typeof SCHEDULE_PAIR_SCHEMA>;

/** Validated `evals/magpie/schedule.v1.json` manifest. */
export type ScheduleManifest = z.infer<typeof SCHEDULE_MANIFEST_SCHEMA>;

/** Validated `evals/magpie/outer/tasks.v1.json` manifest. */
export type OuterTasksManifest = z.infer<typeof OUTER_TASKS_MANIFEST_SCHEMA>;

/** Optional overrides accepted by `buildSchedule` (tests only). */
export type BuildScheduleOptions = {
  root?: string;
};

/** Candidate task/model selection input checked by `assertNoTaskOverride`. */
export type TaskOverrideCheck = {
  tasks?: readonly string[];
  model?: string;
  tier?: string;
};

type PairTemplateBase = {
  pairId: string;
  round: 1 | 2;
  pairOrder: "AB" | "BA";
  smoke: boolean;
};

/** Canonical pair template before binding fixture or Harbor digests. */
export type PairTemplate =
  | (PairTemplateBase & { tier: "inner"; task: InnerFixtureId })
  | (PairTemplateBase & {
      tier: "outer";
      task: (typeof OUTER_TASK_IDS)[number];
    });

/** Fixed 11-pair execution order with both smoke pairs placed first. */
export const PAIR_TEMPLATES: readonly PairTemplate[] = [
  {
    pairId: "inner-r1-01-inclusive-date-filter",
    tier: "inner",
    task: "inclusive-date-filter",
    round: 1,
    pairOrder: "AB",
    smoke: true,
  },
  {
    pairId: "outer-r1-01-constraints-scheduling",
    tier: "outer",
    task: "constraints-scheduling",
    round: 1,
    pairOrder: "AB",
    smoke: true,
  },
  {
    pairId: "inner-r1-02-stable-dedupe",
    tier: "inner",
    task: "stable-dedupe",
    round: 1,
    pairOrder: "BA",
    smoke: false,
  },
  {
    pairId: "inner-r1-03-csv-quoted-fields",
    tier: "inner",
    task: "csv-quoted-fields",
    round: 1,
    pairOrder: "AB",
    smoke: false,
  },
  {
    pairId: "inner-r1-04-cli-exit-status",
    tier: "inner",
    task: "cli-exit-status",
    round: 1,
    pairOrder: "BA",
    smoke: false,
  },
  {
    pairId: "inner-r2-01-inclusive-date-filter",
    tier: "inner",
    task: "inclusive-date-filter",
    round: 2,
    pairOrder: "BA",
    smoke: false,
  },
  {
    pairId: "inner-r2-02-stable-dedupe",
    tier: "inner",
    task: "stable-dedupe",
    round: 2,
    pairOrder: "AB",
    smoke: false,
  },
  {
    pairId: "inner-r2-03-csv-quoted-fields",
    tier: "inner",
    task: "csv-quoted-fields",
    round: 2,
    pairOrder: "BA",
    smoke: false,
  },
  {
    pairId: "inner-r2-04-cli-exit-status",
    tier: "inner",
    task: "cli-exit-status",
    round: 2,
    pairOrder: "AB",
    smoke: false,
  },
  {
    pairId: "outer-r1-02-log-summary-date-ranges",
    tier: "outer",
    task: "log-summary-date-ranges",
    round: 1,
    pairOrder: "BA",
    smoke: false,
  },
  {
    pairId: "outer-r1-03-multi-source-data-merger",
    tier: "outer",
    task: "multi-source-data-merger",
    round: 1,
    pairOrder: "AB",
    smoke: false,
  },
];
