import type { StopRecord } from "../records/delivery.types.ts";

type BuildStopErrorOptions = {
  stop: StopRecord;
  guardRunId?: string;
  cause?: unknown;
};

/** Ends a build. `stop` says where, why, and how to go on. */
export class BuildStopError extends Error {
  readonly stop: StopRecord;
  /** Run whose snapshot holds the files from before the stopped step. */
  readonly guardRunId: string | undefined;

  constructor(options: Readonly<BuildStopErrorOptions>) {
    const { stop, guardRunId, cause } = options;
    super(stop.reason, { cause });
    this.name = "BuildStopError";
    this.stop = stop;
    this.guardRunId = guardRunId;
  }
}
