import { readRemoteFacts } from "../handoff/readGitHubContext/readGitHubContext.ts";
import { formatPaths } from "../report/reportFormatHelpers.ts";
import type { PublishContext } from "./publish.types.ts";
import { writePublishFile } from "./publicationStoreHelpers.ts";
import {
  buildBranchRef,
  compareCommit,
  listAnnouncedPaths,
  listChangedPaths,
  listConfirmedPaths,
  listUnconfirmedPaths,
  readBranchState,
  readIndexState,
} from "./publishGitReadHelpers.ts";
import {
  buildManualFix,
  buildOtherFilesFix,
  buildRetryFix,
  createCommandStop,
  createPublishStop,
} from "./publishStopHelpers.ts";
import { runPublishCommand } from "./runPublishCommand/runPublishCommand.ts";

const _LITERAL_PATHSPEC_PREFIX = ":(literal)";

/**
 * Formats paths as a list for `--pathspec-file-nul`.
 *
 * Each path is marked as literal on its own. `GIT_LITERAL_PATHSPECS` would do
 * the same, but the person's hooks inherit it, and their patterns such as
 * `*.ts` would silently match nothing.
 */
function _formatPathspecs(paths: readonly string[]): string {
  return paths
    .map((path) => {
      return `${_LITERAL_PATHSPEC_PREFIX}${path}\0`;
    })
    .join("");
}

/** Refuses to go on unless the new branch is checked out. */
export async function assertBranchCheckedOut(
  context: Readonly<PublishContext>,
): Promise<void> {
  const { checkedOutRef } = await readBranchState(context);
  if (checkedOutRef !== buildBranchRef(context)) {
    const { branch } = context.handoff;
    throw createPublishStop({
      problem: `The new branch ${branch} is not checked out any more.`,
      fix: buildRetryFix({
        context,
        advice: `Go back to it with \`git switch ${branch}\`.`,
      }),
    });
  }
}

/** Creates the new branch at `HEAD`, or switches to it if it is ours. */
export async function switchToBranch(
  options: Readonly<{ context: PublishContext; doesExist: boolean }>,
): Promise<void> {
  const { context, doesExist } = options;
  const { branch } = context.handoff;
  const result = await runPublishCommand({
    context,
    tool: "git",
    args: [
      "switch",
      ...(doesExist ? ["--no-guess"] : ["--no-track", "-c"]),
      branch,
    ],
  });
  if (result.exitCode !== 0) {
    throw createCommandStop({
      context,
      name: "git switch",
      result,
      advice: "Repair what Git or its hook reported above.",
    });
  }
}

/** Builds the advice for a person who wants other files than confirmed. */
async function _buildOtherFilesAdvice(
  context: Readonly<PublishContext>,
): Promise<string> {
  const announcedPaths = await listAnnouncedPaths(context);
  return buildOtherFilesFix({ context, announcedPaths });
}

/**
 * Refuses working files that are not the ones of the final check run.
 *
 * The advice depends on the commit. Before it exists, only the working files
 * hold what the build made, so `git restore` would destroy that.
 */
async function _assertFilesConfirmed(
  options: Readonly<{ context: PublishContext; isCommitted: boolean }>,
): Promise<void> {
  const { context, isCommitted } = options;
  const changedPaths = await listChangedPaths(context);
  if (changedPaths.length === 0) {
    return;
  }
  throw createPublishStop({
    problem: `These files are not the confirmed ones any more. A hook or a person changed them: ${formatPaths(changedPaths)}.`,
    fix: isCommitted
      ? buildRetryFix({
          context,
          advice:
            "Look at them with `git diff`, and put them back, for example with `git restore -- <file>` if the new commit is right.",
        })
      : `Do not use \`git restore\`: nothing is committed yet, so it would also remove what the build made. ${await _buildOtherFilesAdvice(context)}`,
  });
}

/** Refuses if anything else is staged now than before the first action. */
async function _assertOtherEntries(
  options: Readonly<{ context: PublishContext; otherEntriesSha256: string }>,
): Promise<Set<string>> {
  const { context, otherEntriesSha256 } = options;
  const index = await readIndexState(context);
  if (index.otherEntriesSha256 !== otherEntriesSha256) {
    throw createPublishStop({
      problem:
        "The staged version of a file outside of this pull request changed.",
      fix: buildRetryFix({
        context,
        advice:
          "Stage exactly what was staged before. `git status` shows what is staged now.",
      }),
    });
  }
  return index.paths;
}

/** Refuses to commit anything but the confirmed files on the pinned commit. */
export async function assertReadyToCommit(
  options: Readonly<{ context: PublishContext; otherEntriesSha256: string }>,
): Promise<Set<string>> {
  const { context } = options;
  await _assertFilesConfirmed({ context, isCommitted: false });
  return _assertOtherEntries(options);
}

/** Lets Git know about new files, because `--only` takes no unknown ones. */
async function _addNewFiles(
  options: Readonly<{
    context: PublishContext;
    stagedPaths: ReadonlySet<string>;
  }>,
): Promise<void> {
  const { context, stagedPaths } = options;
  const newPaths = listConfirmedPaths(context).filter((path) => {
    return !stagedPaths.has(path);
  });
  if (newPaths.length === 0) {
    return;
  }
  const listPath = await writePublishFile({
    scope: context.scope,
    buildId: context.handoff.buildId,
    fileName: "new-paths.txt",
    text: _formatPathspecs(newPaths),
  });
  const result = await runPublishCommand({
    context,
    tool: "git",
    args: [
      "add",
      "--intent-to-add",
      `--pathspec-from-file=${listPath}`,
      "--pathspec-file-nul",
    ],
  });
  if (result.exitCode !== 0) {
    throw createCommandStop({
      context,
      name: "git add",
      result,
      advice: "Repair what Git reported above.",
    });
  }
}

/** Commits the confirmed files, with the person's hooks and signing. */
export async function commitFiles(
  options: Readonly<{
    context: PublishContext;
    stagedPaths: ReadonlySet<string>;
  }>,
): Promise<void> {
  const { context } = options;
  const { scope, handoff } = context;
  const { buildId, title } = handoff;
  await _addNewFiles(options);
  const messagePath = await writePublishFile({
    scope,
    buildId,
    fileName: "commit-message.txt",
    text: `${title}\n`,
  });
  const listPath = await writePublishFile({
    scope,
    buildId,
    fileName: "commit-paths.txt",
    text: _formatPathspecs(listConfirmedPaths(context)),
  });
  const result = await runPublishCommand({
    context,
    tool: "git",
    args: [
      "commit",
      "--only",
      "-F",
      messagePath,
      `--pathspec-from-file=${listPath}`,
      "--pathspec-file-nul",
    ],
  });
  if (result.exitCode !== 0) {
    throw createCommandStop({
      context,
      name: "git commit",
      result,
      advice: "Repair what Git or its hook reported above.",
      alternative: await _buildOtherFilesAdvice(context),
    });
  }
}

/**
 * Requires that the new branch has exactly the confirmed commit on top.
 *
 * It decides by the only parent and the files, so a commit that was made just
 * before a crash still counts.
 */
export async function readOwnCommit(
  context: Readonly<PublishContext>,
): Promise<string> {
  const { branch, head } = context.handoff;
  const { branchHead } = await readBranchState(context);
  if (branchHead === undefined || branchHead === head) {
    throw createPublishStop({
      problem: `The branch ${branch} has no new commit.`,
      fix: buildRetryFix({
        context,
        advice: "See what happened with `git reflog`.",
      }),
    });
  }
  const comparison = await compareCommit({ context, sha: branchHead });
  const { hasRightParent, extra, missing } = comparison;
  if (hasRightParent && extra.length === 0 && missing.length === 0) {
    return branchHead;
  }
  const details = [
    ...(hasRightParent ? [] : ["it does not follow the pinned commit alone"]),
    ...(extra.length === 0 ? [] : [`it also holds ${formatPaths(extra)}`]),
    ...(missing.length === 0 ? [] : [`it lacks ${formatPaths(missing)}`]),
  ];
  throw createPublishStop({
    problem: `The commit on ${branch} is not the confirmed one: ${details.join("; ")}.`,
    fix: buildManualFix({
      context,
      advice:
        "Look at it with `git show --stat`. If it is right, push it and open the pull request yourself.",
    }),
  });
}

/** Refuses a commit that does not hold the files as they were confirmed. */
async function _assertCommitConfirmed(
  options: Readonly<{ context: PublishContext; sha: string }>,
): Promise<void> {
  const { context } = options;
  const paths = await listUnconfirmedPaths(options);
  if (paths.length > 0) {
    throw createPublishStop({
      problem: `The commit does not hold these files as you confirmed them, probably because of a hook: ${formatPaths(paths)}.`,
      fix: buildManualFix({
        context,
        advice:
          "Look at it with `git show`. If it is right, push it and open the pull request yourself.",
      }),
    });
  }
}

/** Refuses if the remote leads somewhere else than confirmed. */
async function _assertSameRemote(
  context: Readonly<PublishContext>,
): Promise<void> {
  const { scope, topLevel, env, handoff } = context;
  const { remote, repository, pushAddress } = handoff;
  const facts = await readRemoteFacts({
    scope,
    topLevel,
    personEnv: env,
    remote,
  });
  if (facts.repository !== repository || facts.pushAddress !== pushAddress) {
    throw createPublishStop({
      problem: `The remote ${remote} does not lead to the confirmed place any more.`,
      fix: buildRetryFix({
        context,
        advice: `Set it back to ${pushAddress ?? repository} with \`git remote set-url\`.`,
      }),
    });
  }
}

/**
 * Allows a push only if nothing but the confirmed commit would leave.
 *
 * A hook may have changed the files, the commit, or what else is staged.
 */
export async function assertReadyToPush(
  options: Readonly<{
    context: PublishContext;
    sha: string;
    otherEntriesSha256: string;
  }>,
): Promise<void> {
  const { context, sha } = options;
  await assertBranchCheckedOut(context);
  const currentSha = await readOwnCommit(context);
  if (currentSha !== sha) {
    throw createPublishStop({
      problem: `The branch ${context.handoff.branch} moved to another commit.`,
      fix: buildRetryFix({ context, advice: `Go back to the commit ${sha}.` }),
    });
  }
  await _assertFilesConfirmed({ context, isCommitted: true });
  await _assertCommitConfirmed(options);
  await _assertOtherEntries(options);
  await _assertSameRemote(context);
}

/** Pushes the new branch, and nothing else that the person's settings add. */
export async function pushBranch(
  context: Readonly<PublishContext>,
): Promise<void> {
  const ref = buildBranchRef(context);
  const result = await runPublishCommand({
    context,
    tool: "git",
    args: [
      "push",
      "--set-upstream",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      context.handoff.remote,
      `${ref}:${ref}`,
    ],
  });
  if (result.exitCode !== 0) {
    throw createCommandStop({
      context,
      name: "git push",
      result,
      advice: "Repair what Git or the remote reported above.",
    });
  }
}
