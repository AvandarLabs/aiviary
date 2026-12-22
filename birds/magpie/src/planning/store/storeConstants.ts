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

/** Filename for the exclusive per-run update lock inside a run directory. */
export const LOCK_FILENAME = ".lock";

/** Filename for the persistent marker retained after uncertain publication. */
export const BLOCKING_MARKER_FILENAME = ".publication-blocked";

/** Private directory permission mode (`0700`) for planning directories. */
export const PRIVATE_DIR_MODE = 0o700;

/** Private file permission mode (`0600`) for planning records and locks. */
export const PRIVATE_FILE_MODE = 0o600;

/** Actionable recovery guidance appended to terminal plan store errors. */
export const NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";
