import type { StopRecord } from "../records/delivery.types.ts";

/** Ends a build. `stop` says where, why, and how to go on. */
export class BuildStopError extends Error {
  readonly stop: StopRecord;

  constructor(options: Readonly<{ stop: StopRecord; cause?: unknown }>) {
    const { stop, cause } = options;
    super(stop.reason, { cause });
    this.name = "BuildStopError";
    this.stop = stop;
  }
}
