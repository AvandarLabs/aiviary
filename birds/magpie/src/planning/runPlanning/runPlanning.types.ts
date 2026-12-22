import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  PlanningNewRequest,
  PlanningResumeRequest,
} from "../args/args.types.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import type { Conversation } from "../conversation/conversation.types.ts";
import type { OptionId, PlanningDepth } from "../records/records.types.ts";
import type { PlanDeclarations, SavedPlan } from "../store/store.types.ts";
import type { TreeBinding } from "../workspace/workspace.types.ts";

/** Options accepted by `runPlanning` for one Magpie planning invocation. */
export type RunPlanningOptions = {
  argv: readonly string[];
  entry: string;
  cwd: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  version: string;
  signal?: AbortSignal;
};

/** Inputs for building the Stage 1 read-only exploration prompt. */
export type ExplorationPromptInputs = {
  goal: string;
  depth: PlanningDepth;
  declarations: Readonly<PlanDeclarations>;
  tree: Readonly<TreeBinding>;
  baseline: Readonly<Baseline> | undefined;
};

/** Choice selected interactively for one planning question menu. */
export type PromptMenuChoice =
  | { kind: "option"; optionId: OptionId }
  | { kind: "dismiss" };

/** Outcome of prompting all unresolved planning questions sequentially. */
export type QuestionPromptOutcome =
  | { cancelled: false; plan: SavedPlan }
  | { cancelled: true; plan: SavedPlan };

/** Pinned workspace inputs created for a new planning run. */
export type PinnedPlanWorkspace = {
  scope: WorkspaceScope;
  declarations: PlanDeclarations;
  baseline: Baseline | undefined;
  runId: string;
  tree: TreeBinding;
};

/** Full execution context for a new planning run. */
export type NewPlanRunContext = {
  goal: string;
  depth: PlanningDepth;
  scope: WorkspaceScope;
  declarations: PlanDeclarations;
  baseline: Baseline | undefined;
  runId: string;
  tree: TreeBinding;
  isInteractive: boolean;
  entry: string;
  env: Readonly<Record<string, string | undefined>> | undefined;
  signal: AbortSignal | undefined;
  recordSavedRunId: (runId: string) => void;
};

/** Options for recording and emitting an approved or declined plan decision. */
export type RecordDecisionOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  decision: "approved" | "declined";
  digest: string;
  source: "terminal" | "flag";
  signal: AbortSignal | undefined;
};

/** Options for presenting the final pending-draft review and approval gate. */
export type FinalizePendingDraftOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  isInteractive: boolean;
  signal: AbortSignal | undefined;
};

/** Options for Stage 2 drafting over an active RPC conversation. */
export type DraftOnConversationOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  conversation: Conversation;
  signal: AbortSignal | undefined;
};

/** Options for opening a fresh RPC child exclusively for Stage 2 drafting. */
export type DraftWithFreshConversationOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  entry: string;
  env: Readonly<Record<string, string | undefined>> | undefined;
  signal: AbortSignal | undefined;
};

/** Options for handling a parsed new-run planning request. */
export type NewPlanHandlerOptions = {
  request: Readonly<PlanningNewRequest>;
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
  recordSavedRunId: (runId: string) => void;
};

/** Options for handling a parsed `--resume <id>` planning request. */
export type RunResumePlanOptions = {
  request: Readonly<PlanningResumeRequest>;
  runOptions: Readonly<RunPlanningOptions>;
  isInteractive: boolean;
  recordSavedRunId: (runId: string) => void;
};
