import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Draft } from "../../planning/records/records.types.ts";
import type { RunPlanningOptions } from "../../planning/runPlanning/runPlanning.types.ts";
import type { BuildRecord, StopRecord } from "../records/delivery.types.ts";

/** Asks a person to pick one answer. It is `undefined` if they cancel. */
export type DeliveryTerminal = {
  select: (
    options: Readonly<{
      question: string;
      options: readonly string[];
      signal: AbortSignal;
    }>,
  ) => Promise<number | undefined>;
};

/** Options of `runDelivery`, the same as for planning. */
export type RunDeliveryOptions = RunPlanningOptions;

/** Why a build stopped, and which snapshot belongs to that stop. */
export type SavedStop = {
  stop: StopRecord;
  /** Run whose snapshot holds the files from before the stopped step. */
  stopGuardRunId?: string;
};

/** A build as a command leaves it, ready to be reported. */
export type FinishedBuild = {
  scope: WorkspaceScope;
  draft: Draft;
  record: BuildRecord;
  /** Why the build stopped now. It is missing if the command succeeded. */
  savedStop?: SavedStop;
};
