import type { Selection } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanningDepth } from "../records/records.types.ts";

/** Parsed new-run planning CLI request. */
export type PlanningNewRequest = {
  kind: "new";
  goal: string | undefined;
  depth: PlanningDepth | undefined;
  selection: Selection;
  baselineRunId: string | undefined;
  nonInteractive: boolean;
};

/** Action requested when resuming an existing planning run. */
export type PlanningResumeAction =
  | { kind: "continue" }
  | { kind: "answers"; rawAnswers: string }
  | { kind: "assume-defaults" }
  | { kind: "status" }
  | { kind: "approve"; digest: string }
  | { kind: "decline" };

/** Parsed resume planning CLI request. */
export type PlanningResumeRequest = {
  kind: "resume";
  runId: string;
  action: PlanningResumeAction;
  nonInteractive: boolean;
};

/** Discriminated result of parsing Magpie planning CLI arguments. */
export type PlanningRequest =
  | { kind: "help" }
  | { kind: "version" }
  | PlanningNewRequest
  | PlanningResumeRequest
  | { kind: "error"; message: string; fix: string };

/** Typed CLI argument parsing error returned before doing work. */
export type PlanningErrorResult = {
  kind: "error";
  message: string;
  fix: string;
};

/** Collected `parseArgs` token summary used during planning CLI validation. */
export type CollectedTokens = {
  tokenCount: number;
  seenOptions: Set<string>;
  stringValues: Map<string, string>;
  sawTerminator: boolean;
  prePositionals: string[];
  postPositionals: string[];
};
