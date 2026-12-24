import { withRecordLock } from "../../privateRecords/recordLockHelpers.ts";
import {
  createPlanLockFromRecord,
  createPlanRecordRef,
} from "./planRecordHelpers.ts";
import type { WithPlanRunLockOptions } from "./store.types.ts";
import { withPlanRunLockedError } from "./storeLockError.ts";

/**
 * Serializes one mutating planning operation under the exclusive per-run lock,
 * retaining `.publication-blocked` whenever an outcome becomes ambiguous.
 */
export async function withPlanRunLock<TResult>(
  options: Readonly<WithPlanRunLockOptions<TResult>>,
): Promise<TResult> {
  return withPlanRunLockedError({
    runId: options.runId,
    run: () => {
      return withRecordLock({
        ref: createPlanRecordRef(options),
        expectedCollectionIdentity: options.expectedPlansIdentity,
        expectedRecordIdentity: options.expectedRunIdentity,
        io: options.io,
        run: (lock) => {
          return options.operation(createPlanLockFromRecord(lock));
        },
      });
    },
  });
}
