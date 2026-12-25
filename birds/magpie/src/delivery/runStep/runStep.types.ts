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
} from "../records/delivery.types.ts";
import type { ApprovedPlan } from "../store/planPinHelpers.ts";
import type { SavedBuild } from "../store/storeHelpers.ts";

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
