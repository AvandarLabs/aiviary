import type { BigIntStats } from "node:fs";
import type { ManifestPresentEntry } from "../../guards/checkpoint/checkpoint.types.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  EffectiveRecordIo,
  RecordIo,
} from "../../privateRecords/privateRecords.types.ts";
import type { PendingUndo, TreeFile } from "../records/delivery.types.ts";

/** Options of `undoFix`. */
export type UndoFixOptions = {
  scope: WorkspaceScope;
  buildId: string;
  /** The rejected fix. Its child must have exited before `after` was read. */
  pending: Readonly<PendingUndo>;
  io?: Readonly<RecordIo>;
};

/** How an undo ended. After `ok: false` a person has to finish it. */
export type UndoResult =
  | {
      ok: true;
      /** Holds the versions that the fix left. */
      copiesDirectory: string;
    }
  | {
      ok: false;
      /** Escaped and safe to print, like the steps. */
      reason: string;
      manualSteps: string[];
    };

/** One path that the fix changed. A missing version means no file. */
export type UndoChange = {
  path: string;
  before: TreeFile | undefined;
  after: TreeFile | undefined;
  /** Where the older version is written first, in the same folder. */
  tempPath: string;
};

/** One undo while it runs. Its last three fields change on the way. */
export type UndoRun = {
  readonly scope: WorkspaceScope;
  readonly buildId: string;
  readonly pending: Readonly<PendingUndo>;
  readonly io: EffectiveRecordIo;
  readonly changes: readonly UndoChange[];
  readonly snapshotDirectory: string;
  readonly copiesDirectory: string;
  /** Paths that still differ from before the fix, as far as it is known. */
  unsettledPaths: Set<string>;
  /** What the snapshot stores. A file that turned out damaged is removed. */
  entryByPath: Map<string, ManifestPresentEntry>;
  /** Whether every version that the fix left is in `copiesDirectory`. */
  hasCopies: boolean;
};

/** What the disk says about a file that nobody may touch any more. */
export type PinnedStats = Pick<
  BigIntStats,
  "dev" | "ino" | "size" | "mode" | "nlink" | "mtimeNs" | "ctimeNs"
>;
