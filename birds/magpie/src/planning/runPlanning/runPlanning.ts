import { collectInteractiveAnswers } from "./collectInteractiveAnswers.ts";
import { Output } from "@avandar/aiviary-core";
import { makeDeclarationDigestFromChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import type {
  PlanningNewRequest,
  PlanningResumeRequest,
} from "../args/args.types.ts";
import {
  buildPlanningHelp,
  parsePlanningArgs,
} from "../args/argsHelpers/argsHelpers.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import type { Conversation } from "../conversation/conversation.types.ts";
import { openConversation } from "../conversation/openConversation.ts";
import { formatFindingsForTerminal } from "../review/reviewFormatHelpers/reviewFormatHelpers.ts";
import { createReviewFromSavedPlan } from "../review/reviewHelpers.ts";
import type { PlanDeclarations } from "../store/store.types.ts";
import { allocatePlanRunId, saveProgress } from "../store/storeHelpers.ts";
import {
  createPlanningScope,
  scanPlanTree,
} from "../workspace/workspaceHelpers.ts";
import type {
  NewPlanHandlerOptions,
  NewPlanRunContext,
  PinnedPlanWorkspace,
  RunPlanningOptions,
} from "./runPlanning.types.ts";
import {
  draftAndPublishOnConversation,
  exploreInConversation,
  finalizePendingDraft,
  pauseAfterExploration,
} from "./runPlanningDraftHelpers.ts";
import { runResumePlan } from "./runResumePlan.ts";
import {
  assertNotAborted,
  getNewRunInputs,
} from "./runPlanningTerminalHelpers.ts";

export type {
  ExplorationPromptInputs,
  RunPlanningOptions,
} from "./runPlanning.types.ts";

const _NON_RESUMABLE_ERROR_PATTERN =
  /Start a new planning run with --magpie-plan|drifted|already recorded|only --status|blocked after/i;

type PinNewPlanWorkspaceOptions = {
  request: Readonly<PlanningNewRequest>;
  cwd: string;
  home: string | undefined;
  env: Readonly<Record<string, string | undefined>> | undefined;
  signal: AbortSignal | undefined;
};

/** Runs Stage 1 exploration and optional in-session answering/drafting. */
async function _executeNewConversation(
  context: Readonly<NewPlanRunContext>,
  conversation: Conversation,
): Promise<number> {
  const initialProgress = await exploreInConversation({
    context,
    conversation,
  });
  if (initialProgress.questions.length > 0 && !context.isInteractive) {
    return pauseAfterExploration({ context, initialProgress, conversation });
  }
  assertNotAborted(context.signal);
  let currentPlan = await saveProgress({
    scope: context.scope,
    progress: initialProgress,
  });
  context.recordSavedRunId(currentPlan.runId);
  assertNotAborted(context.signal);
  process.stderr.write(
    formatFindingsForTerminal(createReviewFromSavedPlan(currentPlan).findings),
  );
  if (initialProgress.questions.length > 0) {
    const answered = await collectInteractiveAnswers({
      scope: context.scope,
      plan: currentPlan,
      signal: context.signal,
    });
    if (answered === undefined) {
      return 1;
    }
    currentPlan = answered;
  }
  const drafted = await draftAndPublishOnConversation({
    scope: context.scope,
    plan: currentPlan,
    conversation,
    signal: context.signal,
  });
  return finalizePendingDraft({
    scope: context.scope,
    plan: drafted,
    isInteractive: context.isInteractive,
    signal: context.signal,
  });
}

/** Converts parsed check selection into pinned `PlanDeclarations`. */
function _createPlanDeclarations(
  selection: PlanningNewRequest["selection"],
): PlanDeclarations {
  return selection.kind === "declared"
    ? {
        checks: [...selection.checks],
        declarationDigest: selection.declarationDigest,
      }
    : { checks: [], declarationDigest: makeDeclarationDigestFromChecks([]) };
}

/** Loads and announces an explicit historical evidence baseline run. */
async function _loadOptionalBaseline(
  options: Readonly<{
    scope: WorkspaceScope;
    selection: PlanningNewRequest["selection"];
    sourceId: string;
  }>,
): Promise<Baseline | undefined> {
  Output.progress("Validating historical M5 baseline...");
  return loadBaseline(options);
}

/** Pins workspace scope, declarations, optional baseline, and initial tree. */
async function _pinNewPlanWorkspace(
  options: Readonly<PinNewPlanWorkspaceOptions>,
): Promise<PinnedPlanWorkspace> {
  assertNotAborted(options.signal);
  const scope = await createPlanningScope({
    cwd: options.cwd,
    home: options.home,
    env: options.env,
    create: true,
  });
  assertNotAborted(options.signal);
  const declarations = _createPlanDeclarations(options.request.selection);
  const baseline =
    options.request.baselineRunId === undefined
      ? undefined
      : await _loadOptionalBaseline({
          scope,
          selection: options.request.selection,
          sourceId: options.request.baselineRunId,
        });
  assertNotAborted(options.signal);
  const runId = allocatePlanRunId();
  Output.progress("Scanning eligible workspace files...");
  const tree = await scanPlanTree({
    scope,
    runId,
    declarationDigest: declarations.declarationDigest,
  });
  assertNotAborted(options.signal);
  return { scope, declarations, baseline, runId, tree };
}

/** Validates goal, depth, scope, declarations, optional baseline, and tree. */
async function _prepareNewPlanContext(
  options: Readonly<NewPlanHandlerOptions>,
): Promise<NewPlanRunContext | undefined> {
  const { request, runOptions, isInteractive, recordSavedRunId } = options;
  const inputs = await getNewRunInputs({
    request,
    isInteractive,
    signal: runOptions.signal,
  });
  if (inputs === undefined) {
    return undefined;
  }
  const pinned = await _pinNewPlanWorkspace({
    request,
    cwd: runOptions.cwd,
    home: runOptions.home,
    env: runOptions.env,
    signal: runOptions.signal,
  });
  return {
    ...inputs,
    ...pinned,
    isInteractive,
    entry: runOptions.entry,
    env: runOptions.env,
    signal: runOptions.signal,
    recordSavedRunId,
  };
}

/** Handles a new planning run (`--magpie-plan` without `--resume`). */
async function _runNewPlan(
  options: Readonly<NewPlanHandlerOptions>,
): Promise<number> {
  const context = await _prepareNewPlanContext(options);
  if (context === undefined) {
    return 1;
  }
  assertNotAborted(context.signal);
  Output.progress("Opening read-only planning session...");
  const conversation = await openConversation({
    entry: context.entry,
    scope: context.scope,
    runId: context.runId,
    env: context.env,
    signal: context.signal,
  });
  try {
    return await _executeNewConversation(context, conversation);
  } finally {
    await conversation.close().catch(() => {
      return undefined;
    });
  }
}

/** Selects a safe actionable fix hint for a caught planning error. */
function _buildFailureFix(
  options: Readonly<{
    error: unknown;
    message: string;
    resumableRunId: string | undefined;
  }>,
): string {
  const { error, message, resumableRunId } = options;
  if (
    error instanceof Error &&
    "fix" in error &&
    typeof error.fix === "string"
  ) {
    return error.fix;
  }
  if (resumableRunId !== undefined) {
    if (message.includes("Supplied draft digest does not match")) {
      return `Inspect the pending draft SHA-256 with: magpie --magpie-plan --resume ${resumableRunId} --status`;
    }
    if (
      message.includes("became durable") ||
      message.includes("publication commit point")
    ) {
      return `Inspect the saved decision with: magpie --magpie-plan --resume ${resumableRunId} --status`;
    }
    if (!_NON_RESUMABLE_ERROR_PATTERN.test(message)) {
      return `Resume saved progress with: magpie --magpie-plan --resume ${resumableRunId}`;
    }
    return "Start a new planning run with `magpie --magpie-plan`.";
  }
  if (message.includes("refused startup before readiness")) {
    return "Resolve the startup refusal above and retry with `magpie --magpie-plan`.";
  }
  if (message.includes("--magpie-plan") || message.includes("--goal")) {
    return "Resolve the issue above and retry with `magpie --magpie-plan`.";
  }
  return "Start a new planning run with `magpie --magpie-plan` or run `magpie --magpie-plan --help`.";
}

/** Executes a parsed new or resume request with unified error reporting. */
async function _executeParsedRequest(
  options: Readonly<{
    request: PlanningNewRequest | PlanningResumeRequest;
    runOptions: Readonly<RunPlanningOptions>;
  }>,
): Promise<number> {
  const { request, runOptions } = options;
  const isInteractive =
    !request.nonInteractive &&
    process.stdin.isTTY === true &&
    process.stderr.isTTY === true;
  let resumableRunId: string | undefined;
  const recordSavedRunId = (runId: string): void => {
    resumableRunId = runId;
  };
  try {
    assertNotAborted(runOptions.signal);
    return request.kind === "new"
      ? await _runNewPlan({
          request,
          runOptions,
          isInteractive,
          recordSavedRunId,
        })
      : await runResumePlan({
          request,
          runOptions,
          isInteractive,
          recordSavedRunId,
        });
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    Output.error({
      command: "magpie --magpie-plan",
      message: escapeForDisplay(rawMessage),
      fix: escapeForDisplay(
        _buildFailureFix({ error, message: rawMessage, resumableRunId }),
      ),
    });
    return 1;
  }
}

/**
 * Executes one opt-in Magpie planning invocation (`magpie --magpie-plan ...`).
 *
 * Parses arguments strictly, owns terminal prompts and stderr review output,
 * runs read-only RPC generation only when needed, persists private state, and
 * emits exactly one stdout JSON result on successful stage or status exit.
 */
export async function runPlanning(
  options: Readonly<RunPlanningOptions>,
): Promise<number> {
  if (options.signal?.aborted) {
    Output.error({
      command: "magpie --magpie-plan",
      message: "Planning run was interrupted.",
      fix: "Start a new planning run with `magpie --magpie-plan`.",
    });
    return 1;
  }
  const request = parsePlanningArgs(options.argv);
  if (request.kind === "error") {
    Output.error({
      command: "magpie --magpie-plan",
      message: escapeForDisplay(request.message),
      fix: escapeForDisplay(request.fix),
    });
    return 1;
  }
  if (request.kind === "help") {
    process.stdout.write(buildPlanningHelp());
    return 0;
  }
  if (request.kind === "version") {
    process.stdout.write(`magpie ${options.version}\n`);
    return 0;
  }
  return _executeParsedRequest({ request, runOptions: options });
}
