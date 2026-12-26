import { Output } from "@avandar/aiviary-core";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { createDecimalIdentityFromFileIdentity } from "../../planning/sharedHelpers/fileIdentityHelpers.ts";
import type { DeliveryRequest } from "../args/args.types.ts";
import { readGitPins } from "../gitState/gitStateHelpers/gitStateHelpers.ts";
import { listIgnoredPaths } from "../gitState/ignoredPathHelpers/ignoredPathHelpers.ts";
import { assertPlanFitsFirstMessage } from "../messages/taskMessageHelpers/taskMessageHelpers.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { DELIVERY_RECORD_VERSION } from "../records/deliverySchemas.ts";
import { formatPaths } from "../report/reportFormatHelpers.ts";
import {
  openApprovedPlan,
  type ApprovedPlan,
} from "../store/planPinHelpers/planPinHelpers.ts";
import {
  NEW_BUILD_REMEDY,
  allocateBuildId,
  createBuild,
} from "../store/storeHelpers/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers/workspaceLockHelpers.ts";
import { captureTreeState } from "../treeState/treeStateHelpers.ts";
import { createDeliveryContext } from "./createDeliveryContext.ts";
import { runBuildStages } from "./runBuildStages.ts";
import type { FinishedBuild, RunDeliveryOptions } from "./runDelivery.types.ts";

type StartBuildOptions = {
  request: Readonly<Extract<DeliveryRequest, { kind: "new" }>>;
  runOptions: Readonly<RunDeliveryOptions>;
  scope: WorkspaceScope;
  isInteractive: boolean;
};

type NewBuildInputs = StartBuildOptions & {
  buildId: string;
  plan: ApprovedPlan;
};

/** Returns the pins of the plan files, which an approved plan always has. */
function _createPlanPins({ plan }: ApprovedPlan): BuildRecord["planPins"] {
  const { files, draftSha256 } = plan;
  const { draft, decision } = files;
  if (
    draft === undefined ||
    decision === undefined ||
    draftSha256 === undefined
  ) {
    throw new Error(`Plan ${plan.runId} has no intact approval.`);
  }
  return { draft, decision, draftSha256 };
}

/** Creates the first record of a build from its plan, Git, and files. */
async function _createFirstRecord(
  options: Readonly<NewBuildInputs>,
): Promise<BuildRecord> {
  const { request, runOptions, scope, buildId, plan } = options;
  const { cwd, cwdIdentity } = scope;
  const now = new Date().toISOString();
  const personEnv = runOptions.env ?? process.env;
  const startGit = await readGitPins({ scope, personEnv });
  const startIgnoredPaths = await listIgnoredPaths(scope);
  const startTree = await captureTreeState({ scope });
  return {
    version: DELIVERY_RECORD_VERSION,
    buildId,
    planId: request.planId,
    state: "running",
    createdAt: now,
    updatedAt: now,
    workspace: {
      cwd,
      cwdIdentity: createDecimalIdentityFromFileIdentity(cwdIdentity),
    },
    planPins: _createPlanPins(plan),
    checks: plan.draft.declarations.checks,
    startGit,
    base: request.base,
    remote: request.remote,
    steps: [],
    tasks: plan.draft.plan.tasks.map(({ id }) => {
      return {
        taskId: id,
        status: "pending",
        isVerified: false,
        measuredRows: [],
        changedPaths: [],
        outsidePlan: [],
      };
    }),
    rounds: [],
    handEdits: [],
    startIgnoredPaths,
    startTree,
    savedTree: startTree,
    isTreeSaved: true,
  };
}

/** Warns about what limits this build, before any work. */
function _warnAboutLimits(record: Readonly<BuildRecord>): void {
  const { startGit, checks } = record;
  if (startGit === undefined) {
    Output.warning(
      "This folder is not a Git repository, so Magpie cannot offer a pull request.",
    );
  }
  const { dirtyPaths = [] } = startGit ?? {};
  if (dirtyPaths.length > 0) {
    Output.warning(
      `Files with uncommitted changes, which this build may change further: ${formatPaths(dirtyPaths)}`,
    );
  }
  if (checks.length === 0) {
    Output.warning(
      "This plan has no declared checks, so Magpie cannot verify the result.",
    );
  }
}

/** Saves the new build and runs it. The caller holds the workspace lock. */
async function _runNewBuild(
  options: Readonly<NewBuildInputs>,
): Promise<FinishedBuild> {
  const { runOptions, scope, buildId, plan, isInteractive } = options;
  const firstRecord = await _createFirstRecord(options);
  if (runOptions.signal?.aborted) {
    throw Object.assign(new Error("The build was interrupted."), {
      fix: NEW_BUILD_REMEDY,
    });
  }
  const build = await createBuild({ scope, build: firstRecord });
  Output.progress(`Started build ${buildId}.`);
  _warnAboutLimits(build.record);
  const context = createDeliveryContext({
    runOptions,
    scope,
    plan,
    build,
    isInteractive,
  });
  const savedStop = await runBuildStages(context);
  return {
    scope,
    draft: plan.draft,
    record: context.getBuild().record,
    savedStop,
  };
}

/** Starts a build of an approved plan and runs it as far as it goes. */
export async function startBuild(
  options: Readonly<StartBuildOptions>,
): Promise<FinishedBuild> {
  const { request, scope } = options;
  const plan = await openApprovedPlan({ scope, planId: request.planId });
  // Refuses a plan that the model could never be given, before any work.
  assertPlanFitsFirstMessage(plan.draft);
  const buildId = allocateBuildId();
  return withWorkspaceBuildLock({
    scope,
    buildId,
    processId: process.pid,
    run: () => {
      return _runNewBuild({ ...options, buildId, plan });
    },
  });
}
