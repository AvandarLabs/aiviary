import { constants as fsConstants } from "node:fs";
import type {
  RecordCollection,
  RecordWording,
} from "./privateRecords.types.ts";

/** Current schema version of the `.publication-blocked` marker. */
export const BLOCKING_MARKER_VERSION = 1 as const;

/** Strict 32-character lowercase hexadecimal record identifier regex. */
export const RECORD_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Filename for the exclusive update lock inside a record directory. */
export const LOCK_FILENAME = ".lock";

/** Filename for the persistent marker retained after uncertain publication. */
export const BLOCKING_MARKER_FILENAME = ".publication-blocked";

/** Private directory permission mode (`0700`) for record directories. */
export const PRIVATE_DIR_MODE = 0o700;

/** Private file permission mode (`0600`) for records, locks, and markers. */
export const PRIVATE_FILE_MODE = 0o600;

/** Flags that create a new file, and never follow a link or reuse a file. */
export const EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

/**
 * Files each collection may read and write in a record directory.
 *
 * An entry that is neither listed here nor in `RECORD_SUBDIRECTORY_NAMES`
 * counts as an interrupted artifact and closes the record, so a store that
 * adds a file must list it here first.
 */
export const RECORD_FILE_NAMES: Readonly<
  Record<RecordCollection, readonly string[]>
> = {
  plans: ["progress.json", "draft.json", "decision.json"],
  builds: [
    "build.json",
    "step.json",
    "handoff.json",
    "publication.json",
    // Text that publishing hands to Git and `gh` in a file.
    "commit-message.txt",
    "commit-paths.txt",
    "new-paths.txt",
    "pull-request.md",
  ],
};

/**
 * Directories each collection may keep beside its record files.
 *
 * `undone` holds the file versions that an undo removed. `review-diff` holds
 * the two versions of a file while a review compares them, so only a crash
 * leaves it behind. These names are never valid file names for the record
 * functions.
 */
export const RECORD_SUBDIRECTORY_NAMES: Readonly<
  Record<RecordCollection, readonly string[]>
> = {
  plans: [],
  builds: ["undone", "review-diff"],
};

/** Words each collection uses in labels and errors. */
export const RECORD_WORDING: Readonly<Record<RecordCollection, RecordWording>> =
  {
    plans: { workflow: "planning", singular: "plan", unit: "run" },
    builds: { workflow: "delivery", singular: "build", unit: "record" },
  };
