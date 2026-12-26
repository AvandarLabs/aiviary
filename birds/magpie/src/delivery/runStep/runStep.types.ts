import type { StopReason } from "../../guards/bindGuards/bindGuards.types.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  AskConsent,
  BuildConversation,
} from "../conversation/buildConversation.types.ts";
import type { StepEvidence } from "../evidence/readStepEvidence.ts";
import type {
  BuildRecord,
  StepKind,
  StepRecord,
  TreeState,
} from "../records/delivery.types.ts";
import type { ApprovedPlan } from "../store/planPinHelpers/planPinHelpers.ts";
import type { SavedBuild } from "../store/storeHelpers/storeHelpers.ts";

/** What every stage of one build works with. */
export type DeliveryContext = {
  scope: WorkspaceScope;
  /** Absolute path of Magpie's own entry, which children run. */
  entry: string;
  env: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  plan: ApprovedPlan;
  getBuild: () => SavedBuild;
  /** Saves a changed record. It also sets the record's `updatedAt`. */
  save: (update: (record: BuildRecord) => BuildRecord) => Promise<void>;
  askConsent: AskConsent;
  report: (line: string) => void;
};

/** A step that ended by itself, just before it is saved. */
export type FinishedStep = {
  /** The record that is about to be saved, with the step and its files. */
  record: BuildRecord;
  result: StepResult;
  before: TreeState;
  after: TreeState;
};

/** One step to run in an open build child. */
export type RunStepOptions = {
  context: DeliveryContext;
  conversation: BuildConversation;
  /** Names the step in the record, such as `T2` or `measure T2`. */
  label: string;
  kind: StepKind;
  checks: readonly Check[];
  /** Check that must fail before the model may fix what it shows. */
  requiresFailing?: string;
  /** The prompt of a model step. A measurement has none. */
  message?: string;
  /**
   * Adds what follows from the result to the save of the step itself, so that
   * no crash can come between the two.
   *
   * The child is then closed before the files after the step are read, so no
   * other step can follow in it. A step that throws does not call this.
   */
  completeRecord?: (finishedStep: Readonly<FinishedStep>) => BuildRecord;
};

/** A finished step and what its checks showed. */
export type StepResult = {
  step: StepRecord;
  /** Missing for a step without checks, or one that stopped too early. */
  evidence?: StepEvidence;
  /** Why the step did not pass, such as the limit that stopped it. */
  reason?: string;
  /** The guard that ended a `stopped` step. Without it the run was lost. */
  guardStop?: StopReason;
};
