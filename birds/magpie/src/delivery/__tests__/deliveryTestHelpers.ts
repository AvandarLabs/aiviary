import {
  makeDeclarationDigestFromChecks,
  type Check,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { decidePlan } from "../../planning/decision/decisionHelpers.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import { parseDraft } from "../../planning/records/recordsHelpers.ts";
import { createDecimalIdentityFromFileIdentity } from "../../planning/sharedHelpers/fileIdentityHelpers.ts";
import { PLAN_GOAL } from "../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPendingPlan } from "../../planning/store/__tests__/storeTestHelpers.ts";
import type { SavedPlan } from "../../planning/store/store.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import {
  DELIVERY_CHECKS,
  DELIVERY_TASKS,
  createBuild as createBuildRecord,
} from "./buildRecordTestHelpers.ts";

type SeedPlanOptions = {
  /** Any fixture with a validated scope, such as `createPlanHarness()`. */
  fixture: Readonly<{ scope: WorkspaceScope }>;
  /** Declared checks. Defaults to the shared example's. */
  checks?: readonly Check[];
  /** Plan tasks. Default to the shared example's. */
  tasks?: readonly PlanTask[];
};

/** Saves a plan through the real planning store and leaves it undecided. */
export async function seedPendingPlan(
  options: Readonly<SeedPlanOptions>,
): Promise<SavedPlan> {
  const { fixture, checks = DELIVERY_CHECKS, tasks = DELIVERY_TASKS } = options;
  const draft = parseDraft({
    checkIds: checks.map((check) => {
      return check.id;
    }),
    text: JSON.stringify({
      version: 1,
      spec: {
        goal: PLAN_GOAL,
        criteria: [
          { id: "C1", statement: "February 30 is refused." },
          { id: "C2", statement: "The message names the date." },
        ],
        exclusions: ["Do not add time zones."],
      },
      plan: { tasks },
    }),
  });
  return createPendingPlan({
    scope: fixture.scope,
    declarations: {
      checks: [...checks],
      declarationDigest: makeDeclarationDigestFromChecks(checks),
    },
    draft,
  });
}

/** Saves a plan and decides it through the real `decidePlan`. */
export async function seedDecidedPlan(
  options: Readonly<SeedPlanOptions & { decision: "approved" | "declined" }>,
): Promise<SavedPlan> {
  const pending = await seedPendingPlan(options);
  return decidePlan({
    scope: options.fixture.scope,
    expected: pending,
    decision: options.decision,
    digest: pending.draftSha256 ?? "",
    source: "flag",
  });
}

/** Saves a plan with a genuine approval, ready to build. */
export async function seedApprovedPlan(
  options: Readonly<SeedPlanOptions>,
): Promise<SavedPlan> {
  return seedDecidedPlan({ ...options, decision: "approved" });
}

/** Creates the first record of a build that belongs to `scope`. */
export function createWorkspaceBuild(
  options: Readonly<{
    scope: WorkspaceScope;
    overrides?: Readonly<Partial<BuildRecord>>;
  }>,
): BuildRecord {
  const { scope, overrides } = options;
  return createBuildRecord({
    workspace: {
      cwd: scope.cwd,
      cwdIdentity: createDecimalIdentityFromFileIdentity(scope.cwdIdentity),
    },
    ...overrides,
  });
}
