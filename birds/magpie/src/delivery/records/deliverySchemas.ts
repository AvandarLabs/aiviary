import { posix } from "node:path";
import { z } from "zod";
import { MAX_CHECKPOINT_FILES } from "../../guards/checkpoint/checkpoint.types.ts";
import {
  MAX_DECLARED_CHECKS,
  parseChecks,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { CHECK_FAILURE_KIND_SCHEMA } from "../../guards/evidence/recordsHelpers/recordSchemaHelpers.ts";
import {
  MAX_REPAIR_COUNT,
  isValidIsoTimestamp,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { MAX_TASKS } from "../../planning/records/recordsPathHelpers.ts";
import { TASK_ID_SCHEMA } from "../../planning/records/recordsSchemaHelpers.ts";
import { isWellFormedUtf16 } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import {
  DECISION_WORKSPACE_SCHEMA,
  NONNEGATIVE_SAFE_INT_SCHEMA,
  PINNED_FILE_REF_SCHEMA,
  RELATIVE_PATH_SCHEMA,
  SHA256_HEX_SCHEMA,
} from "../../planning/store/storeSchemaHelpers.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import {
  CHECK_ID_SCHEMA,
  haveDistinctIds,
  LINE_SCHEMA,
  GIT_OBJECT_ID_SCHEMA,
  FINDING_ID_SCHEMA,
  CONTROLLER_TEXT_SCHEMA,
} from "./deliverySchemaHelpers.ts";
import {
  MAX_REVIEW_ROUNDS,
  MAX_ROUND_FINDINGS,
  ROUND_RECORD_SCHEMA,
} from "./roundRecordSchemas.ts";

/** Current schema version of the delivery records. */
export const DELIVERY_RECORD_VERSION = 1 as const;

/** Every declared check plus the command of every possible finding. */
const _MAX_ROWS = MAX_DECLARED_CHECKS + MAX_REVIEW_ROUNDS * MAX_ROUND_FINDINGS;

const _RECORD_ID_SCHEMA = z.string().regex(RECORD_ID_PATTERN);
const _GUARD_RUN_ID_SCHEMA = z.string().regex(/^[0-9a-f]{16,64}$/);
const _TIMESTAMP_SCHEMA = z.string().refine(isValidIsoTimestamp);

/** Strict Zod schema for one check result with exactly one kind of outcome. */
export const CHECK_ROW_SCHEMA = z
  .strictObject({
    id: CHECK_ID_SCHEMA,
    exitCode: NONNEGATIVE_SAFE_INT_SCHEMA.optional(),
    failureKind: CHECK_FAILURE_KIND_SCHEMA.optional(),
  })
  .refine(
    (row) => {
      return (row.exitCode === undefined) !== (row.failureKind === undefined);
    },
    { message: "A row needs either exitCode or failureKind, never both." },
  );

const _CHECK_ROWS_SCHEMA = z
  .array(CHECK_ROW_SCHEMA)
  .max(_MAX_ROWS)
  .refine(haveDistinctIds, { message: "Rows must have distinct check IDs." });

/** Strict Zod schema for one working file in a scan. */
export const TREE_FILE_SCHEMA = z.strictObject({
  path: RELATIVE_PATH_SCHEMA,
  mode: z.string().regex(/^[0-7]{4}$/),
  size: NONNEGATIVE_SAFE_INT_SCHEMA,
  sha256: SHA256_HEX_SCHEMA,
});

/**
 * Strict Zod schema for the working files at one point.
 *
 * `files` holds exactly the files that Git lists, so a new process sees the
 * same ones. `ignored` holds files that an earlier scan listed and that Git
 * ignores by now, as they were when Magpie last read them.
 */
export const TREE_STATE_SCHEMA = z.strictObject({
  files: z.array(TREE_FILE_SCHEMA).max(MAX_CHECKPOINT_FILES),
  absent: z.array(RELATIVE_PATH_SCHEMA),
  ignored: z.array(TREE_FILE_SCHEMA).max(MAX_CHECKPOINT_FILES).optional(),
});

/** Strict Zod schema for one path that differs between two tree states. */
export const TREE_CHANGE_SCHEMA = z.strictObject({
  path: RELATIVE_PATH_SCHEMA,
  change: z.enum(["added", "changed", "deleted"]),
});

/**
 * An uncommitted file, relative to the workspace.
 *
 * The workspace can be a subfolder of its repository, so a file outside it
 * starts with `../`. No tree scan covers such a file, so its name may hold a
 * backslash. `.` and `..` are tracked files that a folder has replaced.
 */
const _DIRTY_PATH_SCHEMA = z.string().refine((path) => {
  return (
    isWellFormedUtf16(path) &&
    !path.includes("\0") &&
    !path.startsWith("/") &&
    !path.endsWith("/") &&
    posix.normalize(path) === path
  );
});

/** Strict Zod schema for the Git state that a build must not move. */
export const GIT_PINS_SCHEMA = z.strictObject({
  branch: LINE_SCHEMA.optional(),
  head: GIT_OBJECT_ID_SCHEMA.optional(),
  indexSha256: SHA256_HEX_SCHEMA,
  dirtyPaths: z.array(_DIRTY_PATH_SCHEMA),
});

/** Strict Zod schema for the two kinds of step. */
export const STEP_KIND_SCHEMA = z.enum(["model", "measurement"]);

/**
 * Strict Zod schema for how a step ended.
 *
 * `verified`, `failed` and `unverified` are ledger verdicts. `omitted` is a
 * clean finish with nothing due, `measured` a step without a model,
 * `not-reproduced` a fix whose command already passed, and `stopped` a guard
 * stop, an abort or lost evidence.
 */
export const STEP_OUTCOME_SCHEMA = z.enum([
  "verified",
  "failed",
  "unverified",
  "omitted",
  "measured",
  "not-reproduced",
  "stopped",
]);

/** Strict Zod schema for one finished step. */
export const STEP_RECORD_SCHEMA = z.strictObject({
  stepNumber: z.int().positive(),
  kind: STEP_KIND_SCHEMA,
  label: LINE_SCHEMA,
  outcome: STEP_OUTCOME_SCHEMA,
  guardRunId: _GUARD_RUN_ID_SCHEMA.optional(),
  startRows: _CHECK_ROWS_SCHEMA,
  rows: _CHECK_ROWS_SCHEMA,
  repairs: NONNEGATIVE_SAFE_INT_SCHEMA.max(MAX_REPAIR_COUNT),
  changes: z.array(TREE_CHANGE_SCHEMA),
  startedAt: _TIMESTAMP_SCHEMA,
  endedAt: _TIMESTAMP_SCHEMA,
});

/**
 * Strict Zod schema for the progress of one plan task.
 *
 * A task is `built` when its model step finished, and `done` when its measured
 * checks are recorded too. `isVerified` needs at least one due check.
 */
export const TASK_RECORD_SCHEMA = z.strictObject({
  taskId: TASK_ID_SCHEMA,
  status: z.enum(["pending", "built", "done"]),
  isVerified: z.boolean(),
  measuredRows: _CHECK_ROWS_SCHEMA,
  changedPaths: z.array(RELATIVE_PATH_SCHEMA),
  outsidePlan: z.array(RELATIVE_PATH_SCHEMA),
});

/** Strict Zod schema for changes that a person accepted on resume. */
export const HAND_EDIT_SCHEMA = z.strictObject({
  acceptedAt: _TIMESTAMP_SCHEMA,
  source: z.enum(["hand", "unknown"]),
  changes: z.array(TREE_CHANGE_SCHEMA),
});

/** Strict Zod schema for why a build stopped and how to go on. */
export const STOP_RECORD_SCHEMA = z.strictObject({
  stage: CONTROLLER_TEXT_SCHEMA,
  reason: CONTROLLER_TEXT_SCHEMA,
  fix: CONTROLLER_TEXT_SCHEMA,
  failingIds: z.array(CHECK_ID_SCHEMA),
});

/** Strict Zod schema for a rejected fix whose files are being put back. */
export const PENDING_UNDO_SCHEMA = z.strictObject({
  findingId: FINDING_ID_SCHEMA,
  guardRunId: _GUARD_RUN_ID_SCHEMA,
  before: TREE_STATE_SCHEMA,
  after: TREE_STATE_SCHEMA,
});

/**
 * Strict Zod schema for whether a ready build can become a pull request.
 *
 * `none` names what a person has to repair first, and `draft` what is
 * uncertain.
 */
export const OFFER_SCHEMA = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("none"),
    reasons: z
      .array(
        z.strictObject({
          reason: CONTROLLER_TEXT_SCHEMA,
          fix: CONTROLLER_TEXT_SCHEMA,
        }),
      )
      .min(1),
  }),
  z.strictObject({
    kind: z.literal("draft"),
    reasons: z.array(CONTROLLER_TEXT_SCHEMA).min(1),
  }),
  z.strictObject({ kind: z.literal("ready") }),
]);

/** Strict Zod schema for the lifecycle state of a build. */
export const BUILD_STATE_SCHEMA = z.enum([
  "running",
  "stopped",
  "ready",
  "published",
  "closed",
]);

const _CHECKS_SCHEMA = z
  .array(z.strictObject({ id: z.string(), command: z.string() }))
  .refine(
    (checks) => {
      return (
        checks.length === 0 ||
        parseChecks(JSON.stringify(checks)).kind === "declared"
      );
    },
    {
      message: "Checks must follow the --magpie-checks declaration rules.",
    },
  );

const _STEPS_SCHEMA = z.array(STEP_RECORD_SCHEMA).refine(
  (steps) => {
    return steps.every((step, index) => {
      return step.stepNumber > (steps[index - 1]?.stepNumber ?? 0);
    });
  },
  { message: "Step numbers must increase without duplicates." },
);

const _TASKS_SCHEMA = z
  .array(TASK_RECORD_SCHEMA)
  .min(1)
  .max(MAX_TASKS)
  .refine(
    (tasks) => {
      return tasks.every((task, index) => {
        return task.taskId === `T${index + 1}`;
      });
    },
    { message: "Tasks must be in plan order without gaps." },
  );

const _ROUNDS_SCHEMA = z.array(ROUND_RECORD_SCHEMA).refine(
  (rounds) => {
    return rounds.every((round, index) => {
      const isLast = index === rounds.length - 1;
      const isFollowable =
        round.status === "ended" && round.endReason === undefined;
      return round.round === index + 1 && (isLast || isFollowable);
    });
  },
  { message: "Rounds must be in order, each ended before the next one." },
);

/**
 * Strict Zod schema for a version-1 `build.json` record.
 *
 * `startRows`, `postTaskRows` and `finalRows` hold the full check runs. A
 * missing one has not finished, and a plan without checks saves empty lists.
 */
export const BUILD_RECORD_SCHEMA = z
  .strictObject({
    version: z.literal(DELIVERY_RECORD_VERSION),
    buildId: _RECORD_ID_SCHEMA,
    planId: _RECORD_ID_SCHEMA,
    state: BUILD_STATE_SCHEMA,
    createdAt: _TIMESTAMP_SCHEMA,
    updatedAt: _TIMESTAMP_SCHEMA,
    workspace: DECISION_WORKSPACE_SCHEMA.pick({ cwd: true, cwdIdentity: true }),
    planPins: z.strictObject({
      draft: PINNED_FILE_REF_SCHEMA,
      decision: PINNED_FILE_REF_SCHEMA,
      draftSha256: SHA256_HEX_SCHEMA,
    }),
    checks: _CHECKS_SCHEMA,
    startGit: GIT_PINS_SCHEMA.optional(),
    base: LINE_SCHEMA.optional(),
    remote: LINE_SCHEMA.optional(),
    steps: _STEPS_SCHEMA,
    tasks: _TASKS_SCHEMA,
    rounds: _ROUNDS_SCHEMA,
    handEdits: z.array(HAND_EDIT_SCHEMA),
    startRows: _CHECK_ROWS_SCHEMA.optional(),
    postTaskRows: _CHECK_ROWS_SCHEMA.optional(),
    /**
     * Must describe the current files, because it leads straight to the
     * hand-off. Accepting changed files must remove it in the same save, with
     * `offer` and `handoffSha256`.
     */
    finalRows: _CHECK_ROWS_SCHEMA.optional(),
    /** What the project's rules hid before the build. */
    startIgnoredPaths: z.array(_DIRTY_PATH_SCHEMA).optional(),
    startTree: TREE_STATE_SCHEMA.optional(),
    savedTree: TREE_STATE_SCHEMA.optional(),
    /**
     * `false` from the start of a step until the files after it are saved, so a
     * crash leaves `false`. It also stays `false` if files changed outside of a
     * step, because nobody knows who changed them.
     */
    isTreeSaved: z.boolean(),
    /** `true` from accepting changed files until every check ran on them. */
    isRerunDue: z.boolean().optional(),
    pendingUndo: PENDING_UNDO_SCHEMA.optional(),
    stop: STOP_RECORD_SCHEMA.optional(),
    offer: OFFER_SCHEMA.optional(),
    /** Digest of the saved pull request. */
    handoffSha256: SHA256_HEX_SCHEMA.optional(),
    pullRequestUrl: z.url({ protocol: /^https$/ }).optional(),
  })
  .refine(
    (build) => {
      return build.state !== "published" || build.pullRequestUrl !== undefined;
    },
    {
      path: ["pullRequestUrl"],
      message: "A published build needs its pull request URL.",
    },
  );
