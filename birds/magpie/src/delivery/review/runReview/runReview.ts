import { generateStorageHexId } from "../../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { sanitizeReasonText } from "../../../guards/evidence/completion/completionHelpers.ts";
import {
  parseChecks,
  type Check,
} from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  verifyFindings,
  type VisibleRead,
} from "../../../planning/citations/citationsHelpers.ts";
import { CitationError } from "../../../planning/citations/citationsVerifyHelpers.ts";
import type { ConversationPromptResult } from "../../../planning/conversation/conversation.types.ts";
import { openConversation } from "../../../planning/conversation/openConversation.ts";
import { isSafePlanningRelativePath } from "../../../planning/records/recordsPathHelpers.ts";
import type {
  BuildRecord,
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import { findFindingFormProblem } from "../../records/roundRecordSchemas.ts";
import { formatFinding } from "../../report/reportFormatHelpers.ts";
import {
  closeConversation,
  errorToReason,
} from "../../runDelivery/buildStopHelpers.ts";
import type { DeliveryContext } from "../../runStep/runStep.types.ts";
import { STARTING_RUN_LABEL } from "../../schedule/buildStageLabel.ts";
import { createCheckFromFinding } from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import {
  createReviewDiff,
  type ReviewDiff,
} from "../createReviewDiff/createReviewDiff.ts";
import {
  buildReviewMessage,
  findBuildChanges,
} from "../reviewMessageHelpers/reviewMessageHelpers.ts";
import {
  parseReviewResponse,
  type RawFinding,
} from "../reviewSchemas/reviewSchemas.ts";
import { saveRound } from "../saveRound.ts";

type RunReviewOptions = { context: DeliveryContext; round: 1 | 2 };

/** What the reviewer reported and which lines it had read. */
type ReviewAnswer = { findings: RawFinding[]; reads: VisibleRead[] };

/** Returns the run whose snapshot holds the files from before the build. */
function _getStartGuardRunId(build: Readonly<BuildRecord>): string {
  const guardRunId = build.steps.findLast((step) => {
    return step.label === STARTING_RUN_LABEL && step.outcome === "measured";
  })?.guardRunId;
  if (guardRunId === undefined) {
    throw new Error("The build has no snapshot from before its first task.");
  }
  return guardRunId;
}

/**
 * Compares the project with the files from before the build.
 *
 * A changed file that Git ignores by now is only named. No scan covers it any
 * more, so it may have changed again or be gone.
 */
async function _buildDiff(context: DeliveryContext): Promise<ReviewDiff> {
  const { record } = context.getBuild();
  const ignoredPaths = new Set(
    record.savedTree?.ignored?.map((file) => {
      return file.path;
    }),
  );
  const changes = findBuildChanges(record);
  const diff = await createReviewDiff({
    scope: context.scope,
    buildId: record.buildId,
    startGuardRunId: _getStartGuardRunId(record),
    changes: changes.filter(({ path }) => {
      return !ignoredPaths.has(path);
    }),
  });
  const ignoredChanges = changes.flatMap(({ path }) => {
    return ignoredPaths.has(path)
      ? [{ path, reason: "Git ignores it by now." }]
      : [];
  });
  return { ...diff, leftOut: [...diff.leftOut, ...ignoredChanges] };
}

/** Asks one fresh read-only child once. It is gone when this returns. */
async function _askReviewer(
  options: Readonly<{ context: DeliveryContext; message: string }>,
): Promise<ConversationPromptResult> {
  const { entry, scope, signal, env } = options.context;
  const conversation = await openConversation({
    entry,
    scope,
    runId: generateStorageHexId(),
    signal,
    env,
  });
  try {
    return await conversation.prompt(options.message);
  } finally {
    await closeConversation(conversation);
  }
}

/** Refuses an answer that names a criterion the plan does not have. */
function _assertKnownCriteria(
  options: Readonly<{
    context: DeliveryContext;
    findings: readonly RawFinding[];
  }>,
): void {
  const { criteria } = options.context.plan.draft.spec;
  const unknownFinding = options.findings.find(({ criterionId }) => {
    return (
      criterionId !== undefined &&
      !criteria.some((criterion) => {
        return criterion.id === criterionId;
      })
    );
  });
  if (unknownFinding !== undefined) {
    throw new Error(
      `Invalid review response: the plan has no criterion ${unknownFinding.criterionId}.`,
    );
  }
}

/** Gets a usable answer, or the reason why there is none. */
async function _getAnswer(
  options: Readonly<{ context: DeliveryContext; message: string }>,
): Promise<ReviewAnswer | { problem: string }> {
  const { context } = options;
  try {
    const { text, reads } = await _askReviewer(options);
    const { findings } = parseReviewResponse(text);
    _assertKnownCriteria({ context, findings });
    return { findings, reads };
  } catch (error: unknown) {
    // An interrupted review stops the build, so that a resume asks again.
    if (context.signal.aborted) {
      throw new Error("The build was interrupted.", { cause: error });
    }
    return { problem: errorToReason(error) };
  }
}

/** Finds why a finding's citation does not verify, if it does not. */
async function _findCitationProblem(
  options: Readonly<{
    context: DeliveryContext;
    finding: Readonly<RawFinding>;
    reads: readonly VisibleRead[];
  }>,
): Promise<string | undefined> {
  const { context, finding, reads } = options;
  const { path, line, excerpt, observed } = finding;
  if (!isSafePlanningRelativePath(path)) {
    return `Magpie cannot check a citation of ${path}.`;
  }
  try {
    await verifyFindings({
      scope: context.scope,
      findings: [{ observation: observed, path, line, excerpt }],
      reads,
    });
    return undefined;
  } catch (error: unknown) {
    if (error instanceof CitationError) {
      return error.failures.join(" ");
    }
    throw error;
  }
}

/** Finds why a finding's command may not run, if it may not. */
function _findCommandProblem(
  options: Readonly<{
    check: Readonly<Check>;
    earlier: ReadonlyArray<Readonly<FindingRecord>>;
  }>,
): string | undefined {
  const { check, earlier } = options;
  const repeated = earlier.find((finding) => {
    return finding.command === check.command;
  });
  if (repeated !== undefined) {
    return `Its command repeats the one of ${repeated.id}.`;
  }
  const selection = parseChecks(JSON.stringify([check]));
  return selection.kind === "invalid" ? selection.reason : undefined;
}

/** Numbers the findings, and marks those that Magpie cannot use. */
async function _createFindings(
  options: Readonly<RunReviewOptions & { answer: ReviewAnswer }>,
): Promise<FindingRecord[]> {
  const { context, round, answer } = options;
  const { checks } = context.getBuild().record;
  const findings: FindingRecord[] = [];
  for (const [index, finding] of answer.findings.entries()) {
    const id = `R${round}F${index + 1}`;
    const check = createCheckFromFinding({
      finding: { id, command: finding.command },
      checks,
    });
    const problem =
      findFindingFormProblem(finding) ??
      _findCommandProblem({ check, earlier: findings }) ??
      (await _findCitationProblem({ context, finding, reads: answer.reads }));
    findings.push({
      id,
      checkId: check.id,
      ...finding,
      ...(problem === undefined
        ? { status: "proposed" }
        : {
            status: "unverified",
            reason: sanitizeReasonText({
              rawReason: problem,
              fallback: "Unknown problem.",
            }),
          }),
    });
  }
  return findings;
}

/** Prints what a review ended with, except findings that still have to run. */
function _reportRound(
  options: Readonly<{ context: DeliveryContext; round: Readonly<RoundRecord> }>,
): void {
  const { context, round } = options;
  if (round.status !== "incomplete" && round.findings.length === 0) {
    context.report(
      "The review reported no findings. That does not prove that there are no problems.",
    );
  }
  round.findings
    .filter((finding) => {
      return finding.status === "unverified";
    })
    .flatMap(formatFinding)
    .forEach((line) => {
      context.report(line);
    });
}

/**
 * Runs one review round in a fresh read-only child and saves it.
 *
 * The child is gone before this returns, so no command can run beside it. A
 * finding with a bad citation or command is `unverified`, and the rest are
 * `proposed` until `reproduceFindings` runs them. Without a usable answer the
 * round is `incomplete`, which never means that nothing was found. An abort, a
 * damaged snapshot, or an unreadable project throws and saves nothing.
 */
export async function runReview(
  options: Readonly<RunReviewOptions>,
): Promise<RoundRecord> {
  const { context, round } = options;
  context.report(`Reviewing the changes, round ${round}...`);
  const diff = await _buildDiff(context);
  const leftOutOfDiff = diff.leftOut.map(({ path }) => {
    return path;
  });
  const answer = await _getAnswer({
    context,
    message: buildReviewMessage({
      build: context.getBuild().record,
      draft: context.plan.draft,
      round,
      diff,
    }),
  });
  if ("problem" in answer) {
    context.report(`The review is incomplete: ${answer.problem}`);
    return saveRound({
      context,
      round: { round, status: "incomplete", findings: [], leftOutOfDiff },
    });
  }
  const savedRound = await saveRound({
    context,
    round: {
      round,
      status: "open",
      findings: await _createFindings({ context, round, answer }),
      leftOutOfDiff,
    },
  });
  _reportRound({ context, round: savedRound });
  return savedRound;
}
