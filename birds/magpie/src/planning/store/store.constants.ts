export {
  BLOCKING_MARKER_FILENAME,
  LOCK_FILENAME,
} from "../../privateRecords/privateRecords.constants.ts";

/** Maximum byte size permitted for one private `progress.json` (16 MiB). */
export const MAX_PROGRESS_BYTES = 16 * 1024 * 1024;

/** Maximum byte size permitted for one private `draft.json` (16 MiB). */
export const MAX_DRAFT_BYTES = 16 * 1024 * 1024;

/** Maximum byte size permitted for one private `decision.json` (16 KiB). */
export const MAX_DECISION_BYTES = 16 * 1024;

/** Filename for mutable pre-draft planning progress inside a run directory. */
export const PROGRESS_FILENAME = "progress.json";

/** Filename for the immutable frozen planning draft inside a run directory. */
export const DRAFT_FILENAME = "draft.json";

/** Filename for the single exclusive decision record inside a run directory. */
export const DECISION_FILENAME = "decision.json";

/** Actionable recovery guidance appended to terminal plan store errors. */
export const NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";
