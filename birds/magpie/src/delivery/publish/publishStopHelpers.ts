import { buildShortCommit } from "../gitState/gitMoveHelpers/gitMoveHelpers.ts";
import type { Handoff } from "../handoff/handoff.types.ts";
import { formatPaths } from "../report/reportFormatHelpers.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import type { Publication, PublishContext } from "./publish.types.ts";
import type { PublishCommandResult } from "./runPublishCommand/runPublishCommand.ts";

type CreateCommandStopOptions = {
  context: PublishContext;
  name: string;
  result: PublishCommandResult;
  advice: string;
  /** Another way on, for a person who does not want to repeat the command. */
  alternative?: string;
};

/** Builds the command that publishes, and that continues after a stop. */
export function buildOpenCommand(
  options: Readonly<Pick<PublishContext, "handoff" | "handoffSha256">>,
): string {
  const { handoff, handoffSha256 } = options;
  return `${buildResumeCommand(handoff.buildId)} --open-pr ${handoffSha256}`;
}

/** Creates a stop with its own advice. */
export function createPublishStop(
  options: Readonly<{ problem: string; fix: string }>,
): Error & { fix: string } {
  return Object.assign(new Error(options.problem), { fix: options.fix });
}

/** Advises to repair a cause and to run the same command again. */
export function buildRetryFix(
  options: Readonly<{ context: Readonly<PublishContext>; advice: string }>,
): string {
  const { context, advice } = options;
  return `${advice} Then run the same command again: \`${buildOpenCommand(context)}\`.`;
}

/** Advises to finish by hand what this command must not touch. */
export function buildManualFix(
  options: Readonly<{ context: Readonly<PublishContext>; advice: string }>,
): string {
  const { context, advice } = options;
  return `${advice} Then end the build with \`${buildResumeCommand(context.handoff.buildId)} --close\`.`;
}

/**
 * Explains how to publish other files than the confirmed ones.
 *
 * It holds only until the commit exists. `announcedPaths` are the new files
 * that Git was told about, which a resume would report as staged since.
 */
export function buildOtherFilesFix(
  options: Readonly<{
    context: PublishContext;
    announcedPaths: readonly string[];
  }>,
): string {
  const { context, announcedPaths } = options;
  const { buildId, startBranch } = context.handoff;
  const steps = [
    `go back with \`git switch ${startBranch}\``,
    ...(announcedPaths.length === 0
      ? []
      : [
          `unstage these new files with \`git reset -- <file>\`: ${formatPaths(announcedPaths)}`,
        ]),
    `resume with \`${buildResumeCommand(buildId)} --accept-changes\``,
  ];
  return `To publish the files as they are now, ${steps.join(", then ")}. Every check runs again, and you confirm a new pull request.`;
}

/** Creates the stop for a command that failed. Its output was shown before. */
export function createCommandStop(
  options: Readonly<CreateCommandStopOptions>,
): Error & { fix: string } {
  const { context, name, result, advice, alternative } = options;
  const { exitCode, signal } = result;
  return createPublishStop({
    problem: `\`${name}\` failed (${exitCode === undefined ? (signal ?? "no exit code") : `exit ${exitCode}`}).`,
    fix: [buildRetryFix({ context, advice }), alternative]
      .filter(Boolean)
      .join(" "),
  });
}

/** Describes the push, which only its own record knows about. */
function _describePush(
  options: Readonly<{ publication: Readonly<Publication>; remote: string }>,
): string {
  const { publication, remote } = options;
  switch (publication.push) {
    case undefined:
      return "nothing was pushed";
    case "started":
      return `the push to ${remote} may have arrived`;
    case "done":
      return `it was pushed to ${remote}`;
  }
}

/** Describes the pull request, which only its own record knows about. */
function _describePullRequest(publication: Readonly<Publication>): string {
  const { pullRequest } = publication;
  switch (pullRequest?.status) {
    case undefined:
      return "no pull request was opened";
    case "started":
      return "a pull request may be open";
    case "done":
      return `the pull request is ${pullRequest.url}`;
  }
}

/**
 * Says in one sentence what a publication has made so far.
 *
 * `branchHead` is the commit of the new branch now, if there is one.
 */
export function describePublication(
  options: Readonly<{
    publication: Publication;
    handoff: Handoff;
    branchHead: string | undefined;
  }>,
): string {
  const { publication, handoff, branchHead } = options;
  const { branch, head, remote } = handoff;
  const parts = [
    branchHead === undefined
      ? `there is no local branch ${branch}`
      : `there is the local branch ${branch} ${
          branchHead === head
            ? "without a new commit"
            : `with commit ${buildShortCommit(branchHead)}`
        }`,
    _describePush({ publication, remote }),
    _describePullRequest(publication),
  ];
  return `So far, ${parts.join(", ")}.`;
}
