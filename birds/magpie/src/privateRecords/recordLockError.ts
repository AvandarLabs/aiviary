import type { RecordDescriptor } from "./privateRecords.types.ts";
import { RECORD_WORDING } from "./privateRecords.constants.ts";
import { buildRecordTitle } from "./recordPrimitivesHelpers.ts";

/** Refuses a held or leftover lock without abandoning a live writer. */
export class RecordLockedError extends Error {
  /** Recovery guidance shared by locked reads and writes. */
  readonly fix: string;

  /** Identifies the locked record, keeping a failed open as the cause. */
  constructor(ref: Readonly<RecordDescriptor>, options?: ErrorOptions) {
    const { workflow } = RECORD_WORDING[ref.collection];
    super(
      `${buildRecordTitle(ref)} is locked by another writer or a leftover lock.`,
      options,
    );
    this.name = "RecordLockedError";
    this.fix = `Wait for the other ${workflow} command to finish, then retry the same command. If none is running, the lock is left over. ${ref.remedy}`;
  }
}
