import type { Publication, PublishContext } from "./publish.types.ts";
import { createPullRequest, findOwnPullRequest } from "./publishGhHelpers.ts";
import {
  assertBranchCheckedOut,
  assertReadyToCommit,
  assertReadyToPush,
  commitFiles,
  pushBranch,
  readOwnCommit,
  switchToBranch,
} from "./publishGitHelpers.ts";
import {
  buildBranchRef,
  readBranchState,
  readIndexState,
} from "./publishGitReadHelpers.ts";
import {
  readPublication,
  writePublication,
} from "./publicationStoreHelpers.ts";
import {
  buildRetryFix,
  createPublishStop,
  describePublication,
} from "./publishStopHelpers.ts";

type PublishOptions = {
  context: PublishContext;
  /**
   * Refuses if anything differs from what the person confirmed: the files, the
   * branch, `HEAD`, the index, the remote, or the text. It runs before the
   * first action.
   */
  assertStillConfirmed: () => Promise<void>;
};

/** One publication while it runs. */
type PublishRun = PublishOptions & {
  /** The saved progress. It is missing until the first action starts. */
  publication: Publication | undefined;
};

/** Saves progress, so that a crash right after it loses nothing. */
async function _save(
  options: Readonly<{ run: PublishRun; publication: Publication }>,
): Promise<Publication> {
  const { run, publication } = options;
  const { scope, handoff } = run.context;
  run.publication = await writePublication({
    scope,
    buildId: handoff.buildId,
    publication,
  });
  return run.publication;
}

/** Stops between two actions if the person interrupted the command. */
function _assertNotInterrupted(context: Readonly<PublishContext>): void {
  if (context.signal.aborted) {
    throw createPublishStop({
      problem: "Publishing was interrupted.",
      fix: buildRetryFix({ context, advice: "Nothing has to be repaired." }),
    });
  }
}

/**
 * Decides whether a branch with the new name is ours to use.
 *
 * It is if this build created it and nothing was committed on it.
 */
function _assertBranchUsable(
  options: Readonly<{
    context: PublishContext;
    branchHead: string | undefined;
    savedPublication: Publication | undefined;
  }>,
): void {
  const { context, branchHead, savedPublication: savedPublication } = options;
  const { branch, head } = context.handoff;
  if (
    branchHead === undefined ||
    (branchHead === head && savedPublication !== undefined)
  ) {
    return;
  }
  const hasSameDigest =
    savedPublication?.handoffSha256 === context.handoffSha256;
  if (hasSameDigest && savedPublication?.commit !== undefined) {
    throw createPublishStop({
      problem: `The new branch ${branch} is not checked out any more.`,
      fix: buildRetryFix({
        context,
        advice: `Go back to it with \`git switch ${branch}\`.`,
      }),
    });
  }
  throw createPublishStop({
    problem: `A branch named ${branch} already exists, and it is not the one that this pull request needs.`,
    fix: buildRetryFix({
      context,
      advice: `Look at it with \`git log ${branch}\`, and rename or remove it.`,
    }),
  });
}

/**
 * Creates the new branch and switches to it, unless that is done.
 *
 * `saved` can belong to an older pull request of this build, whose commit
 * failed. Its branch is then used again.
 */
async function _ensureBranch(
  options: Readonly<{
    run: PublishRun;
    savedPublication: Publication | undefined;
  }>,
): Promise<Publication> {
  const { run, savedPublication } = options;
  const { context, publication, assertStillConfirmed } = run;
  const { handoff, handoffSha256 } = context;
  const { checkedOutRef, branchHead } = await readBranchState(context);
  if (publication !== undefined && checkedOutRef === buildBranchRef(context)) {
    return publication.branch === "done"
      ? publication
      : _save({ run, publication: { ...publication, branch: "done" } });
  }
  _assertBranchUsable({
    context,
    branchHead,
    savedPublication: savedPublication,
  });
  await assertStillConfirmed();
  _assertNotInterrupted(context);
  const { otherEntriesSha256 } = await readIndexState(context);
  const started = await _save({
    run,
    publication: {
      version: 1,
      handoffSha256,
      otherEntriesSha256,
      branch: "started",
    },
  });
  context.report(`Creating the branch ${handoff.branch}.`);
  await switchToBranch({ context, doesExist: branchHead !== undefined });
  await assertBranchCheckedOut(context);
  return _save({ run, publication: { ...started, branch: "done" } });
}

/** Commits the confirmed files, unless that is done, and returns the commit. */
async function _ensureCommit(
  options: Readonly<{ run: PublishRun; publication: Publication }>,
): Promise<{ publication: Publication; sha: string }> {
  const { run, publication } = options;
  const { context } = run;
  const { commit, otherEntriesSha256 } = publication;
  if (commit?.status === "done") {
    return { publication, sha: commit.sha };
  }
  const { branchHead } = await readBranchState(context);
  if (branchHead === context.handoff.head) {
    _assertNotInterrupted(context);
    const stagedPaths = await assertReadyToCommit({
      context,
      otherEntriesSha256,
    });
    await _save({
      run,
      publication: { ...publication, commit: { status: "started" } },
    });
    context.report("Committing the confirmed files.");
    await commitFiles({ context, stagedPaths });
  }
  const sha = await readOwnCommit(context);
  return {
    sha,
    publication: await _save({
      run,
      publication: {
        ...publication,
        commit: { status: "done", sha },
      },
    }),
  };
}

/** Pushes the new branch, after checking that a hook changed nothing. */
async function _ensurePush(
  options: Readonly<{
    run: PublishRun;
    committedState: Readonly<{ publication: Publication; sha: string }>;
  }>,
): Promise<Publication> {
  const { run, committedState } = options;
  const { context } = run;
  const { publication, sha } = committedState;
  const { otherEntriesSha256 } = publication;
  await assertReadyToPush({ context, sha, otherEntriesSha256 });
  _assertNotInterrupted(context);
  const { branch, remote } = context.handoff;
  const started = await _save({
    run,
    publication: { ...publication, push: "started" },
  });
  context.report(`Pushing ${branch} to ${remote}.`);
  await pushBranch(context);
  return _save({ run, publication: { ...started, push: "done" } });
}

/** Runs the Git actions that are missing until the branch is pushed. */
async function _ensurePushedBranch(run: PublishRun): Promise<Publication> {
  const { context } = run;
  const { scope, handoff, handoffSha256 } = context;
  const savedPublication = await readPublication({
    scope,
    buildId: handoff.buildId,
  });
  run.publication =
    savedPublication?.handoffSha256 === handoffSha256
      ? savedPublication
      : undefined;
  if (run.publication?.push === "done") {
    // What is on GitHub counts now, not what happened here since.
    return run.publication;
  }
  const publication = await _ensureBranch({ run, savedPublication });
  return _ensurePush({
    run,
    committedState: await _ensureCommit({ run, publication }),
  });
}

/** Opens the pull request, unless there already is one with our commit. */
async function _ensurePullRequest(
  options: Readonly<{ run: PublishRun; publication: Publication }>,
): Promise<string> {
  const { run, publication } = options;
  const { context } = run;
  const { commit, pullRequest } = publication;
  if (pullRequest?.status === "done") {
    return pullRequest.url;
  }
  if (commit?.status !== "done") {
    throw new Error("A pull request needs a finished commit.");
  }
  const { sha } = commit;
  _assertNotInterrupted(context);
  const existingUrl = await findOwnPullRequest({ context, sha });
  if (existingUrl === undefined) {
    _assertNotInterrupted(context);
    await _save({
      run,
      publication: { ...publication, pullRequest: { status: "started" } },
    });
    context.report("Opening the pull request.");
  }
  const url = existingUrl ?? (await createPullRequest({ context, sha }));
  await _save({
    run,
    publication: { ...publication, pullRequest: { status: "done", url } },
  });
  return url;
}

/** Adds what exists by now to an error, once anything was started. */
async function _createStopWithProgress(
  options: Readonly<{ run: Readonly<PublishRun>; error: unknown }>,
): Promise<unknown> {
  const { run, error } = options;
  const { context, publication } = run;
  if (publication === undefined) {
    return error;
  }
  const { handoff } = context;
  const { branchHead } = await readBranchState(context);
  const problem = error instanceof Error ? error.message : String(error);
  const progress = describePublication({ publication, handoff, branchHead });
  return Object.assign(new Error(`${problem} ${progress}`, { cause: error }), {
    fix:
      error instanceof Error && "fix" in error
        ? error.fix
        : buildRetryFix({ context, advice: "Repair the cause." }),
  });
}

/**
 * Publishes a confirmed pull request: branch, commit, push, pull request.
 *
 * Every action is saved before and after it runs. After a failure or a crash,
 * the same call finds out what exists and goes on from there, so there is never
 * a second branch, commit, or pull request. It never forces, amends, merges,
 * deletes, or switches back, and it stops before the push if a hook changed
 * anything that was confirmed.
 */
export async function publishBuild(
  options: Readonly<PublishOptions>,
): Promise<{ pullRequestUrl: string }> {
  const run: PublishRun = { ...options, publication: undefined };
  try {
    const publication = await _ensurePushedBranch(run);
    return { pullRequestUrl: await _ensurePullRequest({ run, publication }) };
  } catch (error: unknown) {
    throw await _createStopWithProgress({ run, error });
  }
}
