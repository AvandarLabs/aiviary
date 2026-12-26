import type { z } from "zod";
import type {
  BUILD_RECORD_SCHEMA,
  BUILD_STATE_SCHEMA,
  CHECK_ROW_SCHEMA,
  GIT_PINS_SCHEMA,
  HAND_EDIT_SCHEMA,
  OFFER_SCHEMA,
  PENDING_UNDO_SCHEMA,
  STEP_KIND_SCHEMA,
  STEP_OUTCOME_SCHEMA,
  STEP_RECORD_SCHEMA,
  STOP_RECORD_SCHEMA,
  TASK_RECORD_SCHEMA,
  TREE_CHANGE_SCHEMA,
  TREE_FILE_SCHEMA,
  TREE_STATE_SCHEMA,
} from "./deliverySchemas.ts";
import type {
  FINDING_RECORD_SCHEMA,
  FINDING_STATUS_SCHEMA,
  ROUND_RECORD_SCHEMA,
} from "./roundRecordSchemas.ts";

/** One check's result: an exit code, or why there is none. */
export type CheckRow = z.infer<typeof CHECK_ROW_SCHEMA>;

/** One working file at the time of a scan. */
export type TreeFile = z.infer<typeof TREE_FILE_SCHEMA>;

/** The working files at one point, plus known paths that are missing. */
export type TreeState = z.infer<typeof TREE_STATE_SCHEMA>;

/** One path that differs between two tree states. */
export type TreeChange = z.infer<typeof TREE_CHANGE_SCHEMA>;

/** The Git state that a build must not move. */
export type GitPins = z.infer<typeof GIT_PINS_SCHEMA>;

/** Whether a step prompts the model or only runs checks. */
export type StepKind = z.infer<typeof STEP_KIND_SCHEMA>;

/** How a step ended, judged from its ledger. */
export type StepOutcome = z.infer<typeof STEP_OUTCOME_SCHEMA>;

/** One finished step. A task's model step has the task ID as its `label`. */
export type StepRecord = z.infer<typeof STEP_RECORD_SCHEMA>;

/** Progress of one plan task. */
export type TaskRecord = z.infer<typeof TASK_RECORD_SCHEMA>;

/** What is known about a review finding so far. */
export type FindingStatus = z.infer<typeof FINDING_STATUS_SCHEMA>;

/** One review finding with its evidence and status. */
export type FindingRecord = z.infer<typeof FINDING_RECORD_SCHEMA>;

/** One review round, saved once the reviewer has answered. */
export type RoundRecord = z.infer<typeof ROUND_RECORD_SCHEMA>;

/** Whether a ready build can become a pull request, and why not. */
export type Offer = z.infer<typeof OFFER_SCHEMA>;

/** Changes that a person accepted when the build resumed. */
export type HandEdit = z.infer<typeof HAND_EDIT_SCHEMA>;

/** Why a build stopped and how to go on. */
export type StopRecord = z.infer<typeof STOP_RECORD_SCHEMA>;

/** A rejected fix whose files are still being put back. */
export type PendingUndo = z.infer<typeof PENDING_UNDO_SCHEMA>;

/** Lifecycle state of a build. */
export type BuildState = z.infer<typeof BUILD_STATE_SCHEMA>;

/** Validated version-1 `build.json` record. */
export type BuildRecord = z.infer<typeof BUILD_RECORD_SCHEMA>;
