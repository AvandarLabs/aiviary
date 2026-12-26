import type { Draft } from "../../../planning/records/records.types.ts";
import type { BuildRecord, Offer } from "../../records/delivery.types.ts";
import { buildResumeCommand } from "../../report/reportHelpers.ts";
import { deriveCriterionStatuses } from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import { removeCredentials } from "../gitHubAddressHelpers/gitHubAddressHelpers.ts";
import type { GitHubContext, HandoffFiles } from "../handoff.types.ts";

type DeriveOfferOptions = {
  build: Readonly<BuildRecord>;
  draft: Readonly<Pick<Draft, "spec" | "plan">>;
  git: Readonly<GitHubContext>;
  files: Readonly<HandoffFiles>;
};

type Obstacle = Extract<Offer, { kind: "none" }>["reasons"][number];

const _NEW_BUILD_FIX =
  "then start a new build with `magpie --magpie-build <plan-id>`.";

/** Finds the declared checks that did not pass in the final run. */
function _findFailingChecks(build: Readonly<BuildRecord>): Obstacle[] {
  const { checks, startRows = [], finalRows = [], buildId } = build;
  const fix = `Repair what it shows, then run \`${buildResumeCommand(buildId)} --accept-changes\`.`;
  return checks.flatMap(({ id }) => {
    const [startRow, finalRow] = [startRows, finalRows].map((rows) => {
      return rows.find((row) => {
        return row.id === id;
      });
    });
    if (finalRow?.exitCode === 0) {
      return [];
    }
    const result =
      finalRow?.exitCode === undefined
        ? `has no result (${finalRow?.failureKind ?? "it did not run"})`
        : `fails (exit ${finalRow.exitCode})`;
    const didFailBefore =
      startRow?.exitCode !== undefined && startRow.exitCode !== 0;
    const history = didFailBefore ? " It also failed before the build." : "";
    return [{ reason: `Check ${id} ${result}.${history}`, fix }];
  });
}

/** Finds why GitHub cannot be reached with the chosen remote, if so. */
function _findRemoteObstacles(
  options: Readonly<Pick<DeriveOfferOptions, "build" | "git">>,
): Obstacle[] {
  const { build, git } = options;
  const { remote, repository, base, isPushedToFork } = git;
  const resumeCommand = buildResumeCommand(build.buildId);
  if (repository === undefined || remote === undefined) {
    return [
      remote === undefined
        ? {
            reason: "There is no GitHub remote.",
            fix: `Add one with \`git remote add origin <address>\`, fetch it, then run \`${resumeCommand}\`. Choose between several with --remote <name>.`,
          }
        : {
            // A branch can follow an address instead of a named remote.
            reason: `The remote ${removeCredentials(remote)} does not exist or is not on GitHub.`,
            fix: `Choose another one with \`${resumeCommand} --remote <name>\`.`,
          },
    ];
  }
  if (isPushedToFork === true) {
    return [
      {
        reason: `A push to the remote ${remote} goes to another GitHub repository than ${repository}. Magpie opens no pull requests from forks.`,
        fix: `Let it push to ${repository} with \`git config --unset-all remote.${remote}.pushurl\`, or choose another remote with \`${resumeCommand} --remote <name>\`. Or publish the files yourself.`,
      },
    ];
  }
  if (base !== undefined) {
    return [];
  }
  return [
    build.base === undefined
      ? {
          reason: "The base branch is not known.",
          fix: `Name it with \`${resumeCommand} --base <branch>\`.`,
        }
      : {
          reason: `Git knows no branch ${build.base} of the remote ${remote}.`,
          fix: `Fetch it with \`git fetch ${remote}\`, then run \`${resumeCommand}\`. Or name another one with --base <branch>.`,
        },
  ];
}

/** Finds why a new branch cannot start from `HEAD`, if so. */
function _findHeadObstacles(git: Readonly<GitHubContext>): Obstacle[] {
  // Another branch or commit now would be a move of Git, which a resume
  // refuses.
  return [
    ...(git.branch === undefined
      ? [
          {
            reason: "No branch is checked out (detached HEAD).",
            fix: `Publish the files yourself. Or switch to a branch, ${_NEW_BUILD_FIX}`,
          },
        ]
      : []),
    ...(git.head === undefined
      ? [
          {
            reason: "The repository has no commit yet.",
            fix: `Publish the files yourself. Or make a first commit, ${_NEW_BUILD_FIX}`,
          },
        ]
      : []),
  ];
}

/** Finds what keeps this folder from having a pull request. */
function _findRepositoryObstacles(
  options: Readonly<DeriveOfferOptions>,
): Obstacle[] {
  const { build, git, files } = options;
  if (!git.hasRepository) {
    return [
      {
        reason: "This folder was not a Git repository when the build started.",
        fix: `Publish the files yourself. Or create a repository, ${_NEW_BUILD_FIX}`,
      },
    ];
  }
  const resumeCommand = buildResumeCommand(build.buildId);
  return [
    ..._findHeadObstacles(git),
    ..._findRemoteObstacles(options),
    ...(git.hasGh
      ? []
      : [
          {
            reason: "The GitHub command `gh` is not on PATH.",
            fix: `Install it from https://cli.github.com, then run \`${resumeCommand}\`.`,
          },
        ]),
    ...(files.files.length === 0
      ? [
          {
            reason: "The build left no files to commit.",
            fix: `End the build with \`${resumeCommand} --close\`.`,
          },
        ]
      : []),
  ];
}

/** Counts files in words. */
function _formatCount(
  options: Readonly<{ count: number; noun: string }>,
): string {
  const { count, noun } = options;
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Lists the IDs of the findings with one status. */
function _listFindingIds(
  options: Readonly<{
    build: Readonly<BuildRecord>;
    status: "open" | "unverified";
  }>,
): string {
  const { build, status } = options;
  return build.rounds
    .flatMap((round) => {
      return round.findings;
    })
    .flatMap((finding) => {
      return finding.status === status ? [finding.id] : [];
    })
    .join(", ");
}

/**
 * Lists what a reviewer of the pull request has to know.
 *
 * The reasons go into the public description, so they hold counts and IDs, but
 * no names of files that stay behind.
 */
function _listDraftReasons(options: Readonly<DeriveOfferOptions>): string[] {
  const { build, draft, files } = options;
  const unverifiedCriteria = deriveCriterionStatuses({
    draft,
    finalRows: build.finalRows ?? [],
  })
    .flatMap((criterion) => {
      return criterion.isVerified ? [] : [criterion.criterionId];
    })
    .join(", ");
  const openIds = _listFindingIds({ build, status: "open" });
  const unverifiedIds = _listFindingIds({ build, status: "unverified" });
  const isReviewIncomplete = build.rounds.some((round) => {
    return round.status === "incomplete";
  });
  const { mixedPaths, leftOutPaths } = files;
  return [
    ...(build.checks.length === 0
      ? ["The plan has no checks, so nothing was proved."]
      : []),
    ...(unverifiedCriteria === ""
      ? []
      : [`These criteria are not verified: ${unverifiedCriteria}.`]),
    ...(openIds === "" ? [] : [`These problems are still open: ${openIds}.`]),
    ...(unverifiedIds === ""
      ? []
      : [`These findings could not be shown: ${unverifiedIds}.`]),
    ...(isReviewIncomplete ? ["The review is incomplete."] : []),
    ...(mixedPaths.length === 0
      ? []
      : [
          `${_formatCount({ count: mixedPaths.length, noun: "file" })} that the build changed already had uncommitted edits before the build. This change holds what is left of them.`,
        ]),
    ...(leftOutPaths.length === 0
      ? []
      : [
          `${_formatCount({ count: leftOutPaths.length, noun: "uncommitted file" })} of the working folder stayed out, so the checks may have used more than this change.`,
        ]),
  ];
}

/**
 * Decides whether a finished build can become a pull request.
 *
 * Something that a person has to repair first allows none, and says how. What
 * is only uncertain makes a draft, which lists it.
 */
export function deriveOffer(options: Readonly<DeriveOfferOptions>): Offer {
  const obstacles = [
    ..._findFailingChecks(options.build),
    ..._findRepositoryObstacles(options),
  ];
  if (obstacles.length > 0) {
    return { kind: "none", reasons: obstacles };
  }
  const reasons = _listDraftReasons(options);
  return reasons.length === 0 ? { kind: "ready" } : { kind: "draft", reasons };
}
