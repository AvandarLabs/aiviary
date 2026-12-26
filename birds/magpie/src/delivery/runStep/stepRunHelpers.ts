import type { SettledBuildStatus } from "../conversation/buildConversation.types.ts";
import type { StepEvidence } from "../evidence/readStepEvidence.ts";
import type { TreeState, TreeChange } from "../records/delivery.types.ts";
import { diffTreeStates } from "../treeState/treeStateHelpers.ts";
import type { RunStepOptions } from "./runStep.types.ts";

/** One step while it runs. Its last six fields fill up on the way. */
export type StepRun = {
  readonly request: Readonly<RunStepOptions>;
  readonly stepNumber: number;
  readonly startedAt: string;
  /** The files as the build last left them, if it knows them. */
  readonly lastFiles: TreeState | undefined;
  /**
   * Files to save after a stop instead of the current ones.
   *
   * Set when files changed outside of a step. A resume then still finds those
   * changes and shows them, because a person may have made them.
   */
  keptFiles: TreeState | undefined;
  /** Run whose snapshot the child has named, even if it is lost later. */
  snapshotRunId: string | undefined;
  before: TreeState | undefined;
  status: SettledBuildStatus | undefined;
  after: TreeState | undefined;
  evidence: StepEvidence | undefined;
};

/**
 * Says who can have changed files outside of a step.
 *
 * A command that the model left running outlives its step, so such a change is
 * not proof of a hand edit.
 */
export const UNKNOWN_WRITER =
  "A person, or a process that this build left running, may have written them.";

/** Lists the files that changed during the step, as far as it is known. */
export function getStepChanges(
  run: Readonly<Pick<StepRun, "before" | "after">>,
): TreeChange[] {
  const { before, after } = run;
  return before === undefined || after === undefined
    ? []
    : diffTreeStates({ before, after });
}
