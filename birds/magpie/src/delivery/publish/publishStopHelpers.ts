import type { Handoff } from "../handoff/handoff.types.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import type { Publication, PublishContext } from "./publish.types.ts";
import type { PublishCommandResult } from "./runPublishCommand.ts";

const _SHORT_COMMIT_LENGTH = 12;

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
  context: Readonly<PublishContext>,
  advice: string,
): string {
  return `${advice} Then run the same command again: \`${buildOpenCommand(context)}\`.`;
}

/** Advises to finish by hand what this command must not touch. */
export function buildManualFix(
  context: Readonly<PublishContext>,
  advice: string,
): string {
  return `${advice} Then end the build with \`${buildResumeCommand(context.handoff.buildId)} --close\`.`;
}

/** Creates the stop for a command that failed. Its output was shown before. */
export function createCommandStop(
  options: Readonly<{
    context: PublishContext;
    name: string;
    result: PublishCommandResult;
    advice: string;
  }>,
): Error & { fix: string } {
  const { context, name, result, advice } = options;
  const { exitCode, signal } = result;
  return createPublishStop({
    problem: `\`${name}\` failed (${exitCode === undefined ? (signal ?? "no exit code") : `exit ${exitCode}`}).`,
    fix: buildRetryFix(context, advice),
  });
}

/** Describes the push, which only its own record knows about. */
function _describePush(
  publication: Readonly<Publication>,
  remote: string,
): string {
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
  const commit =
    branchHead === head
      ? "without a new commit"
      : `with commit ${branchHead?.slice(0, _SHORT_COMMIT_LENGTH)}`;
  const parts = [
    branchHead === undefined
      ? `there is no local branch ${branch}`
      : `there is the local branch ${branch} ${commit}`,
    _describePush(publication, remote),
    _describePullRequest(publication),
  ];
  return `So far, ${parts.join(", ")}.`;
}
