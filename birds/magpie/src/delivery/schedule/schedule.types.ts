import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type {
  CriterionId,
  ManualVerification,
  PlanTask,
  TaskId,
} from "../../planning/records/records.types.ts";
import type { CheckRow } from "../records/delivery.types.ts";

/** Options accepted by `planChecksForTask`. */
export type PlanTaskChecksOptions = {
  tasks: readonly PlanTask[];
  taskIndex: number;
  checks: readonly Check[];
  startRows: readonly CheckRow[];
};

/** The checks that one task must pass, and those it only records. */
export type TaskCheckPlan = {
  gating: Check[];
  measured: Check[];
};

/** One task's evidence for a criterion: a check result or a manual step. */
export type CriterionLinkStatus =
  | { taskId: TaskId; checkId: string; exitCode?: number }
  | { taskId: TaskId; manual: ManualVerification };

/** Whether the final run proved a criterion, with each piece of evidence. */
export type CriterionStatus = {
  criterionId: CriterionId;
  statement: string;
  isVerified: boolean;
  links: CriterionLinkStatus[];
};

/** What follows a review round: the second round or the final run. */
export type RoundDecision =
  | { kind: "review"; round: 2 }
  | { kind: "final"; reason: string };

/** The next piece of work in a build. */
export type Stage =
  | { kind: "start" | "post-task-run" | "final-run" | "handoff" | "done" }
  /** Every declared check once more, on files that a person accepted. */
  | { kind: "rerun" }
  | { kind: "undo"; findingId: string }
  | { kind: "task" | "measure-task"; taskIndex: number }
  | { kind: "review"; round: 1 | 2 }
  | { kind: "reproduce" | "fix"; round: 1 | 2; findingId: string };
