import { posix } from "node:path";
import { z } from "zod";
import { MAX_CHECKPOINT_FILES } from "../../guards/checkpoint/checkpoint.types.ts";
import {
  MAX_DECLARED_CHECKS,
  parseChecks,
  type Check,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { CHECK_FAILURE_KIND_SCHEMA } from "../../guards/evidence/recordsHelpers/recordSchemaHelpers.ts";
import {
  MAX_REPAIR_COUNT,
  isValidIsoTimestamp,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  CHECK_ID_PATTERN,
  MAX_TASKS,
  isValidExcerpt,
  isValidProse,
} from "../../planning/records/recordsPathHelpers.ts";
import {
  CRITERION_ID_SCHEMA,
  FINDING_SCHEMA,
  TASK_ID_SCHEMA,
} from "../../planning/records/recordsSchemaHelpers.ts";
import { isWellFormedUtf16 } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import {
  DECISION_WORKSPACE_SCHEMA,
  NONNEGATIVE_SAFE_INT_SCHEMA,
  PINNED_FILE_REF_SCHEMA,
  RELATIVE_PATH_SCHEMA,
  SHA256_HEX_SCHEMA,
} from "../../planning/store/storeSchemaHelpers.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";

/** Current schema version of the delivery records. */
export const DELIVERY_RECORD_VERSION = 1 as const;

/** Highest number of review rounds in one build. */
export const MAX_REVIEW_ROUNDS = 2;

/** Highest number of findings in one review round. */
export const MAX_ROUND_FINDINGS = 4;

/** Every declared check plus the command of every possible finding. */
const _MAX_ROWS = MAX_DECLARED_CHECKS + MAX_REVIEW_ROUNDS * MAX_ROUND_FINDINGS;

const _RECORD_ID_SCHEMA = z.string().regex(RECORD_ID_PATTERN);
const _GUARD_RUN_ID_SCHEMA = z.string().regex(/^[0-9a-f]{16,64}$/);
const _CHECK_ID_SCHEMA = z.string().regex(CHECK_ID_PATTERN);
const _FINDING_ID_SCHEMA = z.string().regex(/^R[12]F[1-4]$/);
const _TIMESTAMP_SCHEMA = z.string().refine(isValidIsoTimestamp);

const _LINE_SCHEMA = z.string().refine(isValidExcerpt, {
  message: "Text must be one nonblank line within 2 KiB.",
});

const _PROSE_SCHEMA = z.string().refine(isValidProse, {
  message: "Text must be nonblank well-formed Unicode within 2 KiB.",
});

/**
 * Text that the controller writes, such as manual restore steps. It has no
 * length limit, so a long explanation can never make a stop unsavable.
 */
const _CONTROLLER_TEXT_SCHEMA = z.string().refine(
  (text) => {
    return isWellFormedUtf16(text) && text.trim() !== "";
  },
  { message: "Text must be nonblank well-formed Unicode." },
);

/** Returns `true` when no two items share an ID. */
function _haveDistinctIds(
  items: ReadonlyArray<Readonly<{ id: string }>>,
): boolean {
  const ids = items.map((item) => {
    return item.id;
  });
  return new Set(ids).size === ids.length;
}

/** Returns `true` for an empty list or one that M5 would accept. */
function _areValidChecks(checks: readonly Check[]): boolean {
  return (
    checks.length === 0 ||
    parseChecks(JSON.stringify(checks)).kind === "declared"
  );
}

/** Strict Zod schema for one check result with exactly one kind of outcome. */
export const CHECK_ROW_SCHEMA = z
  .strictObject({
    id: _CHECK_ID_SCHEMA,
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
  .refine(_haveDistinctIds, { message: "Rows must have distinct check IDs." });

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
 * `files` holds exactly the files that Git lists, so a new process sees the same
 * ones. `ignored` holds files that an earlier scan listed and that Git ignores
 * by now, as they were when Magpie last read them.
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
 * starts with `../`. M4 never scans such a file, so its name may hold a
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
  branch: _LINE_SCHEMA.optional(),
  head: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
  indexSha256: SHA256_HEX_SCHEMA,
  dirtyPaths: z.array(_DIRTY_PATH_SCHEMA),
});

/** Strict Zod schema for the two kinds of step. */
export const STEP_KIND_SCHEMA = z.enum(["model", "measurement"]);

/**
 * Strict Zod schema for how a step ended.
 *
 * `verified`, `failed` and `unverified` are M5 verdicts. `omitted` is a clean
 * finish with nothing due, `measured` a step without a model, `not-reproduced`
 * a fix whose command already passed, and `stopped` a guard stop, an abort or
 * lost evidence.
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
  label: _LINE_SCHEMA,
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

/** Strict Zod schema for what is known about a review finding so far. */
export const FINDING_STATUS_SCHEMA = z.enum([
  "proposed",
  "unverified",
  "reproduced",
  "fixed",
  "open",
]);

const _UNICODE_SCHEMA = z.string().refine(isWellFormedUtf16, {
  message: "Text must be well-formed Unicode.",
});

/**
 * Strict Zod schema for a finding as the reviewer wrote it.
 *
 * It accepts any citation and command. `findFindingFormProblem` checks those,
 * so one bad finding never costs the others.
 */
export const RAW_FINDING_SCHEMA = z.strictObject({
  title: _LINE_SCHEMA,
  criterionId: CRITERION_ID_SCHEMA.optional(),
  path: _UNICODE_SCHEMA,
  line: z.number(),
  excerpt: _UNICODE_SCHEMA,
  expected: _PROSE_SCHEMA,
  observed: _PROSE_SCHEMA,
  command: _UNICODE_SCHEMA,
});

type FindingForm = Pick<
  z.infer<typeof RAW_FINDING_SCHEMA>,
  "path" | "line" | "excerpt" | "command"
>;

/** Says which part of a citation or command has a wrong form, if one does. */
export function findFindingFormProblem(
  finding: Readonly<FindingForm>,
): string | undefined {
  const { path, line, excerpt, command } = finding;
  if (!RELATIVE_PATH_SCHEMA.safeParse(path).success) {
    return "Its path is not a relative path inside the project.";
  }
  if (!FINDING_SCHEMA.shape.line.safeParse(line).success) {
    return "Its line is not a whole number from 1.";
  }
  if (!isValidExcerpt(excerpt)) {
    return "Its excerpt is not one nonblank line within 2 KiB.";
  }
  return isValidExcerpt(command)
    ? undefined
    : "Its command is not one nonblank line within 2 KiB.";
}

/**
 * Strict Zod schema for one review finding.
 *
 * An `unverified` finding keeps whatever the reviewer cited, because a bad
 * citation or command can be the reason why it is unverified.
 */
export const FINDING_RECORD_SCHEMA = RAW_FINDING_SCHEMA.extend({
  id: _FINDING_ID_SCHEMA,
  checkId: _CHECK_ID_SCHEMA,
  status: FINDING_STATUS_SCHEMA,
  reason: _CONTROLLER_TEXT_SCHEMA.optional(),
}).refine(
  (finding) => {
    return (
      finding.status === "unverified" ||
      findFindingFormProblem(finding) === undefined
    );
  },
  { message: "Only an unverified finding can hold a bad citation or command." },
);

type RoundSummary = {
  round: number;
  status: string;
  findings: ReadonlyArray<Readonly<{ id: string; status: string }>>;
  endReason?: string | undefined;
};

/** Validates a round's finding IDs and what its status allows. */
function _refineRound(
  round: Readonly<RoundSummary>,
  validationContext: z.RefinementCtx,
): void {
  const isOpen = round.status === "open";
  const areOwn = round.findings.every((finding) => {
    return finding.id.startsWith(`R${round.round}F`);
  });
  const hasUnsettled = round.findings.some((finding) => {
    return finding.status === "proposed" || finding.status === "reproduced";
  });
  if (!areOwn || !_haveDistinctIds(round.findings)) {
    validationContext.addIssue({
      code: "custom",
      path: ["findings"],
      message: "Findings must have distinct IDs that name their own round.",
    });
  }
  if (!isOpen && hasUnsettled) {
    validationContext.addIssue({
      code: "custom",
      path: ["findings"],
      message: "Only an open round can hold unsettled findings.",
    });
  }
  if (isOpen && round.endReason !== undefined) {
    validationContext.addIssue({
      code: "custom",
      message: "An open round cannot have an end reason.",
    });
  }
}

/**
 * Strict Zod schema for one review round, saved once the reviewer has answered.
 *
 * Only an open round may hold unsettled findings, so ending one settles them
 * in the same save. `endReason` says why the whole review loop ended in this
 * round. A round that another one follows is therefore ended and has none.
 */
export const ROUND_RECORD_SCHEMA = z
  .strictObject({
    round: z.union([z.literal(1), z.literal(2)]),
    status: z.enum(["open", "incomplete", "ended"]),
    findings: z.array(FINDING_RECORD_SCHEMA).max(MAX_ROUND_FINDINGS),
    leftOutOfDiff: z.array(RELATIVE_PATH_SCHEMA),
    endReason: _CONTROLLER_TEXT_SCHEMA.optional(),
  })
  .superRefine(_refineRound);

/** Strict Zod schema for changes that a person accepted on resume. */
export const HAND_EDIT_SCHEMA = z.strictObject({
  acceptedAt: _TIMESTAMP_SCHEMA,
  source: z.enum(["hand", "unknown"]),
  changes: z.array(TREE_CHANGE_SCHEMA),
});

/** Strict Zod schema for why a build stopped and how to go on. */
export const STOP_RECORD_SCHEMA = z.strictObject({
  stage: _CONTROLLER_TEXT_SCHEMA,
  reason: _CONTROLLER_TEXT_SCHEMA,
  fix: _CONTROLLER_TEXT_SCHEMA,
  failingIds: z.array(_CHECK_ID_SCHEMA),
});

/** Strict Zod schema for a rejected fix whose files are being put back. */
export const PENDING_UNDO_SCHEMA = z.strictObject({
  findingId: _FINDING_ID_SCHEMA,
  guardRunId: _GUARD_RUN_ID_SCHEMA,
  before: TREE_STATE_SCHEMA,
  after: TREE_STATE_SCHEMA,
});

/**
 * Strict Zod schema for whether a ready build can become a pull request.
 *
 * `none` names what a person has to repair first, and `draft` what is uncertain.
 */
export const OFFER_SCHEMA = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("none"),
    reasons: z
      .array(
        z.strictObject({
          reason: _CONTROLLER_TEXT_SCHEMA,
          fix: _CONTROLLER_TEXT_SCHEMA,
        }),
      )
      .min(1),
  }),
  z.strictObject({
    kind: z.literal("draft"),
    reasons: z.array(_CONTROLLER_TEXT_SCHEMA).min(1),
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
  .refine(_areValidChecks, {
    message: "Checks must follow the --magpie-checks declaration rules.",
  });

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
 * `finalRows` must describe the current files, because they lead straight to
 * the hand-off. Accepting changed files must remove them in the same save, with
 * `offer` and `handoffSha256`, the digest of the saved pull request.
 * `isTreeSaved` is `false` from the start of a step until the files after it
 * are saved, so a crash leaves `false`. It also stays `false` if files changed
 * outside of a step, because nobody knows who changed them. `isRerunDue` is
 * `true` from the acceptance of changed files until every check ran on them.
 * `startIgnoredPaths` holds what the project's rules hid before the build.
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
    base: _LINE_SCHEMA.optional(),
    remote: _LINE_SCHEMA.optional(),
    steps: _STEPS_SCHEMA,
    tasks: _TASKS_SCHEMA,
    rounds: _ROUNDS_SCHEMA,
    handEdits: z.array(HAND_EDIT_SCHEMA),
    startRows: _CHECK_ROWS_SCHEMA.optional(),
    postTaskRows: _CHECK_ROWS_SCHEMA.optional(),
    finalRows: _CHECK_ROWS_SCHEMA.optional(),
    startIgnoredPaths: z.array(_DIRTY_PATH_SCHEMA).optional(),
    startTree: TREE_STATE_SCHEMA.optional(),
    savedTree: TREE_STATE_SCHEMA.optional(),
    isTreeSaved: z.boolean(),
    isRerunDue: z.boolean().optional(),
    pendingUndo: PENDING_UNDO_SCHEMA.optional(),
    stop: STOP_RECORD_SCHEMA.optional(),
    offer: OFFER_SCHEMA.optional(),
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
