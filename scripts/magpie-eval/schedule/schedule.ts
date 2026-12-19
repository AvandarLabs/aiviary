import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import type { InnerFixtureId } from "../fixtures/fixtures.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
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

const PAIR_ORDER_SCHEMA = z.enum(["AB", "BA"]);
const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

/** Strict schema for a single scheduled evaluation slot. */
export const SLOT_SCHEMA = z.strictObject({
  commonId: SHA256_SCHEMA,
  tier: TIER_SCHEMA,
  task: TASK_ID_SCHEMA,
  digest: DIGEST_SCHEMA,
  round: z.union([z.literal(1), z.literal(2)]),
  pairId: z.string().regex(PAIR_ID_RE),
  pairOrder: PAIR_ORDER_SCHEMA,
  arm: ARM_SCHEMA,
  order: z.number().int().min(1).max(22),
  agentSeconds: z.union([z.literal(300), z.literal(900), z.literal(1200)]),
  verifierSeconds: z.union([z.literal(60), z.literal(900), z.literal(1200)]),
  model: z.literal(SCHEDULE_MODEL),
  clock: z.literal(SCHEDULE_CLOCK),
  runtime: z.literal(SCHEDULE_RUNTIME),
  smoke: z.boolean(),
});

const OUTER_TASK_ENTRY_SCHEMA = z.strictObject({
  id: z.enum(OUTER_TASK_IDS),
  harborRef: z.string().regex(/^terminal-bench\/[a-z0-9-]+$/),
  digest: DIGEST_SCHEMA,
  agentSeconds: z.union([z.literal(900), z.literal(1200)]),
  verifierSeconds: z.union([z.literal(900), z.literal(1200)]),
  buildLimitSeconds: z.literal(OUTER_BUILD_LIMIT_SECONDS),
});

const OUTER_TASKS_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  dataset: z.literal("terminal-bench-2.1"),
  namespace: z.literal("terminal-bench"),
  buildLimitSeconds: z.literal(OUTER_BUILD_LIMIT_SECONDS),
  tasks: z.array(OUTER_TASK_ENTRY_SCHEMA).length(3),
});

const SCHEDULE_PAIR_SCHEMA = z.strictObject({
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

const SCHEDULE_MANIFEST_SCHEMA = z.strictObject({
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

const INNER_DIGESTS_SCHEMA = z.looseObject({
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

type PairTemplate = {
  pairId: string;
  tier: Tier;
  task: TaskId;
  round: 1 | 2;
  pairOrder: "AB" | "BA";
  smoke: boolean;
};

const PAIR_TEMPLATES: readonly PairTemplate[] = [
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

/** Reads a non-symlink regular JSON file synchronously and validates with Zod. */
function _readJsonSyncSafe<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = realpathSync(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const parsed = schema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
  if (!parsed.success) {
    throw new Error(`${label} failed schema validation.`);
  }
  return parsed.data;
}

/** Expands `"AB"` or `"BA"` into its two ordered evaluation arms. */
function _pairOrderToArms(pairOrder: "AB" | "BA"): [Arm, Arm] {
  return pairOrder === "AB"
    ? ["bare-pi", "magpie-legacy"]
    : ["magpie-legacy", "bare-pi"];
}

/** Reads the four pinned inner `taskDigest` values from `fixtures.v1.json`. */
function _readInnerDigests(realRoot: string): Record<InnerFixtureId, string> {
  const path = join(realRoot, "evals", "magpie", "inner", "fixtures.v1.json");
  const parsed = _readJsonSyncSafe(
    path,
    INNER_DIGESTS_SCHEMA,
    "inner fixtures.v1.json",
  );
  return Object.fromEntries(
    INNER_FIXTURE_IDS.map((id) => {
      return [id, `sha256:${parsed.fixtures[id].taskDigest}`] as const;
    }),
  ) as Record<InnerFixtureId, string>;
}

/**
 * Loads and validates `evals/magpie/outer/tasks.v1.json` against the pinned
 * Terminal-Bench 2.1 allowlist, order, digests, and budgets.
 *
 * @param root Optional repository root.
 * @returns Validated outer task manifest.
 */
export function loadOuterTasks(root = DEFAULT_REPO_ROOT): OuterTasksManifest {
  const realRoot = realpathSync(root);
  const path = join(realRoot, "evals", "magpie", "outer", "tasks.v1.json");
  const manifest = _readJsonSyncSafe(
    path,
    OUTER_TASKS_MANIFEST_SCHEMA,
    "outer tasks.v1.json",
  );
  if (canonicalizeJson(manifest.tasks) !== canonicalizeJson(OUTER_TASKS)) {
    throw new Error(
      "outer/tasks.v1.json drifted from pinned Terminal-Bench table.",
    );
  }
  return manifest;
}

/** Resolves one `PairTemplate` to its concrete `SchedulePair` using pinned digests. */
function _materializePair(
  template: Readonly<PairTemplate>,
  innerDigests: Readonly<Record<InnerFixtureId, string>>,
): SchedulePair {
  if (template.tier === "inner") {
    const digest = innerDigests[template.task as InnerFixtureId];
    return SCHEDULE_PAIR_SCHEMA.parse({
      ...template,
      digest,
      arms: _pairOrderToArms(template.pairOrder),
      agentSeconds: INNER_AGENT_SECONDS,
      verifierSeconds: INNER_VERIFIER_SECONDS,
    });
  }
  const outer = OUTER_TASKS.find((entry) => {
    return entry.id === template.task;
  });
  if (outer === undefined) {
    throw new Error(
      `Unknown outer task in schedule template: ${template.task}`,
    );
  }
  return SCHEDULE_PAIR_SCHEMA.parse({
    ...template,
    digest: outer.digest,
    arms: _pairOrderToArms(template.pairOrder),
    agentSeconds: outer.agentSeconds,
    verifierSeconds: outer.verifierSeconds,
  });
}

/**
 * Builds the expected canonical `schedule.v1.json` object from `root` without
 * writing to disk (used once during contract pinning and during verification).
 *
 * @param root Optional repository root.
 * @returns Canonical `ScheduleManifest`.
 */
export function buildScheduleManifest(
  root = DEFAULT_REPO_ROOT,
): ScheduleManifest {
  const realRoot = realpathSync(root);
  loadOuterTasks(realRoot);
  const innerDigests = _readInnerDigests(realRoot);
  const pairs = PAIR_TEMPLATES.map((template) => {
    return _materializePair(template, innerDigests);
  });
  const body = {
    schemaVersion: 1 as const,
    model: SCHEDULE_MODEL,
    clock: SCHEDULE_CLOCK,
    runtime: SCHEDULE_RUNTIME,
    excludedFromAgentCeiling: [...EXCLUDED_FROM_AGENT_CEILING],
    smokePairIds: [
      "inner-r1-01-inclusive-date-filter",
      "outer-r1-01-constraints-scheduling",
    ] as const,
    totals: {
      innerSlots: 16 as const,
      outerSlots: 6 as const,
      totalSlots: 22 as const,
      innerAgentSeconds: 4800 as const,
      outerAgentSeconds: 6000 as const,
      totalAgentSeconds: TOTAL_AGENT_SECONDS,
    },
    pairs,
  };
  return SCHEDULE_MANIFEST_SCHEMA.parse({
    ...body,
    scheduleId: sha256Hex(canonicalizeJson(body)),
  });
}

/**
 * Loads and verifies `evals/magpie/schedule.v1.json` against pinned fixture
 * digests, outer task allowlist, fixed pair ordering, budgets, and `scheduleId`.
 *
 * @param root Optional repository root.
 * @returns Verified `ScheduleManifest`.
 */
export function loadScheduleManifest(
  root = DEFAULT_REPO_ROOT,
): ScheduleManifest {
  const realRoot = realpathSync(root);
  const path = join(realRoot, "evals", "magpie", "schedule.v1.json");
  const stored = _readJsonSyncSafe(
    path,
    SCHEDULE_MANIFEST_SCHEMA,
    "schedule.v1.json",
  );
  const expected = buildScheduleManifest(realRoot);
  if (canonicalizeJson(stored) !== canonicalizeJson(expected)) {
    throw new Error("schedule.v1.json drifted from canonical M2 schedule.");
  }
  return stored;
}

/**
 * Builds the 22-slot serial counterbalanced schedule bound to `commonId`.
 * Places both smoke pairs first (`inclusive-date-filter` r1 AB, then
 * `constraints-scheduling` r1 AB), followed by remaining inner and outer pairs.
 *
 * @param commonId 64-char hex SHA-256 campaign common-parameter contract ID.
 * @param options Optional repository root override for tests.
 * @returns Ordered 22-element array of validated `Slot` records.
 */
export function buildSchedule(
  commonId: string,
  options: Readonly<BuildScheduleOptions> = {},
): Slot[] {
  const parsedId = SHA256_SCHEMA.safeParse(commonId);
  if (!parsedId.success) {
    throw new Error("Schedule commonId must be a 64-character hex SHA-256.");
  }
  const manifest = loadScheduleManifest(options.root ?? DEFAULT_REPO_ROOT);
  return manifest.pairs.flatMap((pair, pairIndex) => {
    return pair.arms.map((arm, armIndex) => {
      return SLOT_SCHEMA.parse({
        commonId: parsedId.data,
        tier: pair.tier,
        task: pair.task,
        digest: pair.digest,
        round: pair.round,
        pairId: pair.pairId,
        pairOrder: pair.pairOrder,
        arm,
        order: pairIndex * 2 + armIndex + 1,
        agentSeconds: pair.agentSeconds,
        verifierSeconds: pair.verifierSeconds,
        model: manifest.model,
        clock: manifest.clock,
        runtime: manifest.runtime,
        smoke: pair.smoke,
      });
    });
  });
}

/**
 * Rejects any schedule whose slots, count, order, pairing, digests, model,
 * clock, runtime, or budgets deviate from the canonical schedule for `commonId`.
 *
 * @param slots Candidate slot sequence to validate.
 * @param commonId Expected 64-char hex common contract ID.
 * @param options Optional repository root override.
 */
export function assertCanonicalSchedule(
  slots: readonly unknown[],
  commonId: string,
  options: Readonly<BuildScheduleOptions> = {},
): void {
  const expected = buildSchedule(commonId, options);
  if (slots.length !== expected.length) {
    throw new Error(
      `Expected exactly ${expected.length} scheduled slots, got ${slots.length}.`,
    );
  }
  const validated = slots.map((slot, index) => {
    const parsed = SLOT_SCHEMA.safeParse(slot);
    if (!parsed.success) {
      throw new Error(`Scheduled slot at position ${index + 1} is invalid.`);
    }
    return parsed.data;
  });
  if (canonicalizeJson(validated) !== canonicalizeJson(expected)) {
    throw new Error("Schedule deviates from canonical M2 pairing or budgets.");
  }
}

/**
 * Rejects arbitrary task lists, globs, tier subsets, and model overrides.
 *
 * @param check Candidate CLI/driver override parameters.
 */
export function assertNoTaskOverride(check: Readonly<TaskOverrideCheck>): void {
  if (check.tasks !== undefined && check.tasks.length > 0) {
    const hasGlob = check.tasks.some((item) => {
      return /[*?[\]{}]/.test(item);
    });
    throw new Error(
      hasGlob
        ? "Task globs are forbidden; only the pinned 22-slot schedule is allowed."
        : "Arbitrary task lists are forbidden; only the pinned schedule is allowed.",
    );
  }
  if (check.tier !== undefined) {
    throw new Error(
      "Tier overrides are forbidden; run the full pinned schedule.",
    );
  }
  if (check.model !== undefined && check.model !== SCHEDULE_MODEL) {
    throw new Error(
      `Model override rejected; M2 is locked to ${SCHEDULE_MODEL}.`,
    );
  }
}
