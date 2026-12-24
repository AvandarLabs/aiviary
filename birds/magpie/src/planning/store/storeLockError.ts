import { RecordLockedError } from "../../privateRecords/recordLockError.ts";

/** Refuses a held or leftover lock without abandoning a possibly live run. */
export class PlanRunLockedError extends Error {
  /** Recovery guidance shared by locked reads and writes. */
  readonly fix =
    "Wait for the other planning command to finish, then retry the same command. Start a new planning run with --magpie-plan only if no writer is alive.";

  /** Identifies the locked run while preserving a failed open as the cause. */
  constructor(runId: string, options?: ErrorOptions) {
    super(
      `Planning run ${runId} is locked by another writer or a leftover lock.`,
      options,
    );
    this.name = "PlanRunLockedError";
  }
}

/** Runs shared record code, reporting a refused lock as planning's error. */
export async function withPlanRunLockedError<TResult>(
  options: Readonly<{ runId: string; run: () => Promise<TResult> }>,
): Promise<TResult> {
  try {
    return await options.run();
  } catch (error: unknown) {
    if (!(error instanceof RecordLockedError)) {
      throw error;
    }
    throw new PlanRunLockedError(
      options.runId,
      error.cause === undefined ? undefined : { cause: error.cause },
    );
  }
}
