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

/**
 * Names each collection may keep in a record directory. All are files except
 * `undone`, the directory of file versions that an undo removed.
 *
 * Any other name counts as an interrupted artifact and closes the record, so
 * a store that adds a file must list it here first.
 */
export const RECORD_ENTRY_NAMES: Readonly<
  Record<RecordCollection, readonly string[]>
> = {
  plans: ["progress.json", "draft.json", "decision.json"],
  builds: [
    "build.json",
    "step.json",
    "handoff.json",
    "publication.json",
    "undone",
  ],
};

/** Words each collection uses in labels and errors. */
export const RECORD_WORDING: Readonly<Record<RecordCollection, RecordWording>> =
  {
    plans: { workflow: "planning", singular: "plan", unit: "run" },
    builds: { workflow: "delivery", singular: "build", unit: "record" },
  };
