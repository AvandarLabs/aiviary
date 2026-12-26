import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { DeliveryRequest } from "../args/args.types.ts";
import { findGitMove } from "../gitState/gitMoveHelpers/gitMoveHelpers.ts";
import { readGitPins } from "../gitState/gitStateHelpers/gitStateHelpers.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { assertNotPartlyPublished } from "../publish/assertNotPartlyPublished.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { findNextStage } from "../schedule/findNextStage/findNextStage.ts";
import { assertPlanPins } from "../store/planPinHelpers/planPinHelpers.ts";
import { readBuild } from "../store/storeHelpers/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers/workspaceLockHelpers.ts";
import { acceptChanges } from "./acceptChanges/acceptChanges.ts";
import { saveStop } from "./buildStopHelpers.ts";
import { createDeliveryContext } from "./createDeliveryContext.ts";
import { createDeliveryTerminal } from "./createDeliveryTerminal.ts";
import { runBuildStages } from "./runBuildStages.ts";
import type {
  FinishedBuild,
  RunDeliveryOptions,
  SavedStop,
} from "./runDelivery.types.ts";
import { assertBuildIsOpen } from "./savedBuildHelpers.ts";
import { finishPendingUndo } from "./undoRejectedFix.ts";

type ResumeBuildOptions = {
  request: Readonly<Extract<DeliveryRequest, { kind: "resume" }>>;
  runOptions: Readonly<RunDeliveryOptions>;
  scope: WorkspaceScope;
  isInteractive: boolean;
};

/** Creates a refusal that also says how to look at the build. */
function _createRefusal(
  options: Readonly<{ buildId: string; problem: string; fix: string }>,
): Error & { fix: string } {
  const { buildId, problem, fix } = options;
  return Object.assign(new Error(problem), {
    fix: `${fix} See the build with \`${buildResumeCommand(buildId)} --status\`.`,
  });
}

/**
 * Refuses a branch, commit, or index that moved while the build was stopped.
 *
 * A build that started in a plain folder has no Git state to compare.
 */
async function _assertGitDidNotMove(
  options: Readonly<{ scope: WorkspaceScope; record: Readonly<BuildRecord> }>,
): Promise<void> {
  const { scope, record } = options;
  const { buildId, startGit } = record;
  if (startGit === undefined) {
    return;
  }
  const move = findGitMove({
    before: startGit,
    after: await readGitPins({ scope }),
  });
  if (move !== undefined) {
    throw _createRefusal({
      buildId,
      problem: `Git changed since build ${buildId} started. ${move.problem}`,
      fix: `${move.fix} Then run the same command again.`,
    });
  }
}

/** Has changed files accepted, or refuses to go on without that. */
async function _requireAcceptedFiles(
  options: Readonly<{ context: DeliveryContext } & ResumeBuildOptions>,
): Promise<void> {
  const { context, request, isInteractive } = options;
  const { buildId, isAcceptingChanges } = request;
  const answer = await acceptChanges({
    context,
    isAcceptingChanges,
    terminal: isInteractive ? createDeliveryTerminal() : undefined,
  });
  if (answer === "refused") {
    throw _createRefusal({
      buildId,
      problem: `Build ${buildId} did not go on, because the changed files were not accepted.`,
      fix: `Accept them with \`${buildResumeCommand(buildId)} --accept-changes\`, or put them back.`,
    });
  }
}

/**
 * Finishes an interrupted undo before anyone is asked about changed files.
 *
 * Until then the files differ from the saved ones because of the undo itself.
 * Returns why the build stays stopped if the undo fails again.
 */
async function _finishUndo(
  context: DeliveryContext,
): Promise<SavedStop | undefined> {
  try {
    await finishPendingUndo(context);
    return undefined;
  } catch (error: unknown) {
    const stage = buildStageLabel(findNextStage(context.getBuild().record));
    return saveStop({ context, error, stage });
  }
}

/** Checks a stopped build and runs it on. The caller holds the lock. */
async function _continueBuild(
  options: Readonly<ResumeBuildOptions>,
): Promise<FinishedBuild> {
  const { request, runOptions, scope, isInteractive } = options;
  const { buildId, base, remote } = request;
  const build = await readBuild({ scope, buildId });
  assertBuildIsOpen(build.record);
  await assertNotPartlyPublished({ scope, buildId });
  const plan = await assertPlanPins({ scope, build: build.record });
  await _assertGitDidNotMove({ scope, record: build.record });
  const context = createDeliveryContext({
    runOptions,
    scope,
    plan,
    build,
    isInteractive,
  });
  const { draft } = plan;
  const undoStop = await _finishUndo(context);
  if (undoStop !== undefined) {
    const { record } = context.getBuild();
    return { scope, draft, record, savedStop: undoStop };
  }
  await _requireAcceptedFiles({ ...options, context });
  await context.save((record) => {
    return {
      ...record,
      state: "running",
      stop: undefined,
      base: base ?? record.base,
      remote: remote ?? record.remote,
      // Another base or remote is another pull request.
      offer: undefined,
      handoffSha256: undefined,
    };
  });
  const savedStop = await runBuildStages(context);
  const { record } = context.getBuild();
  return { scope, draft, record, savedStop };
}

/**
 * Carries a saved build on from its first unfinished stage.
 *
 * It takes the workspace lock, so a running build is refused, and one whose
 * process is gone can go on. A refusal changes nothing. A `ready` build without
 * changed files has no work left, so it only prepares its pull request again.
 */
export async function resumeBuild(
  options: Readonly<ResumeBuildOptions>,
): Promise<FinishedBuild> {
  const { request, scope } = options;
  return withWorkspaceBuildLock({
    scope,
    buildId: request.buildId,
    processId: process.pid,
    run: () => {
      return _continueBuild(options);
    },
  });
}
