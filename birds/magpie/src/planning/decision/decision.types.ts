import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  DecisionKind,
  DecisionSource,
  EffectivePlanStoreIo,
  HeldPlanLock,
  PlanStoreIo,
  SavedPlan,
} from "../store/store.types.ts";

/** Options accepted by `revalidatePlan`. */
export type RevalidatePlanOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

/** Options accepted by `decidePlan`. */
export type DecidePlanOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  decision: DecisionKind;
  digest: string;
  source: DecisionSource;
  signal?: AbortSignal;
  now?: () => string;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

/** Validated decision inputs prepared before acquiring the per-run lock. */
export type ValidatedDecideInputs = {
  decision: DecisionKind;
  digest: string;
  source: DecisionSource;
  decidedAt: string;
};

/** Options for validating and publishing one decision under the run lock. */
export type DecideUnderLockOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  validated: Readonly<ValidatedDecideInputs>;
  signal: AbortSignal | undefined;
  lock: HeldPlanLock;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};
