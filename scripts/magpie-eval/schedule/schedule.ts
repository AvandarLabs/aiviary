import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import type { InnerFixtureId } from "../fixtures/fixtures.ts";
import {
  EXCLUDED_FROM_AGENT_CEILING,
  INNER_AGENT_SECONDS,
  INNER_DIGESTS_SCHEMA,
  INNER_VERIFIER_SECONDS,
  OUTER_TASKS,
  OUTER_TASKS_MANIFEST_SCHEMA,
  PAIR_TEMPLATES,
  SCHEDULE_CLOCK,
  SCHEDULE_MANIFEST_SCHEMA,
  SCHEDULE_MODEL,
  SCHEDULE_PAIR_SCHEMA,
  SCHEDULE_RUNTIME,
  SHA256_SCHEMA,
  SLOT_SCHEMA,
  TOTAL_AGENT_SECONDS,
} from "./scheduleSchemas.ts";
import type {
  BuildScheduleOptions,
  OuterTasksManifest,
  PairTemplate,
  ScheduleManifest,
  SchedulePair,
  Slot,
  TaskOverrideCheck,
} from "./scheduleSchemas.ts";

export {
  ARM_SCHEMA,
  EXCLUDED_FROM_AGENT_CEILING,
  INNER_AGENT_SECONDS,
  INNER_VERIFIER_SECONDS,
  OUTER_BUILD_LIMIT_SECONDS,
  OUTER_TASK_IDS,
  OUTER_TASKS,
  PAIR_ID_SCHEMA,
  PAIR_ORDER_SCHEMA,
  ROUND_SCHEMA,
  SCHEDULE_CLOCK,
  SCHEDULE_MODEL,
  SCHEDULE_RUNTIME,
  SLOT_ORDER_SCHEMA,
  SLOT_SCHEMA,
  TASK_ID_SCHEMA,
  TIER_SCHEMA,
  TOTAL_AGENT_SECONDS,
} from "./scheduleSchemas.ts";
export type {
  BuildScheduleOptions,
  OuterTasksManifest,
  ScheduleManifest,
  SchedulePair,
  Slot,
  TaskId,
  TaskOverrideCheck,
  Tier,
} from "./scheduleSchemas.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

/** Reads a non-symlink regular JSON file synchronously and validates it. */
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
  return {
    "inclusive-date-filter": `sha256:${parsed.fixtures["inclusive-date-filter"].taskDigest}`,
    "stable-dedupe": `sha256:${parsed.fixtures["stable-dedupe"].taskDigest}`,
    "csv-quoted-fields": `sha256:${parsed.fixtures["csv-quoted-fields"].taskDigest}`,
    "cli-exit-status": `sha256:${parsed.fixtures["cli-exit-status"].taskDigest}`,
  };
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

/** Resolves one `PairTemplate` to its `SchedulePair` using pinned digests. */
function _materializePair(
  template: Readonly<PairTemplate>,
  innerDigests: Readonly<Record<InnerFixtureId, string>>,
): SchedulePair {
  if (template.tier === "inner") {
    return SCHEDULE_PAIR_SCHEMA.parse({
      ...template,
      digest: innerDigests[template.task],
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
 * digests, outer task allowlist, fixed pair ordering, budgets, and
 * `scheduleId`.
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
 * clock, runtime, or budgets deviate from the canonical schedule for
 * `commonId`.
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
