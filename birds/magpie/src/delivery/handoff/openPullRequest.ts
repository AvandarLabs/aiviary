import { Output } from "@avandar/aiviary-core";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { PublishContext } from "../publish/publish.types.ts";
import { publishBuild } from "../publish/publishBuild.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import type { FinishedBuild } from "../runDelivery/runDelivery.types.ts";
import { assertBuildIsOpen } from "../runDelivery/savedBuildHelpers.ts";
import { assertPlanPins } from "../store/planPinHelpers/planPinHelpers.ts";
import {
  readBuild,
  updateBuild,
  type SavedBuild,
} from "../store/storeHelpers/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers/workspaceLockHelpers.ts";
import { findCommandPath } from "./findCommandPath.ts";
import type { Handoff, PreparedHandoff } from "./handoff.types.ts";
import { buildSha256FromHandoff, readHandoff } from "./handoffStoreHelpers.ts";
import { prepareHandoff } from "./prepareHandoff.ts";

type OpenPullRequestOptions = {
  scope: WorkspaceScope;
  env: Readonly<Record<string, string | undefined>>;
  buildId: string;
  /** Digest of the exact pull request that the person confirmed. */
  handoffSha256: string;
  /** Aborts when the person interrupts the command. */
  signal?: AbortSignal;
  /** Whether Git, a hook, a signing tool, or `gh` can ask the person. */
  isInteractive: boolean;
};

/** A ready build with the pull request that a person confirmed. */
type ConfirmedBuild = {
  build: SavedBuild;
  draft: FinishedBuild["draft"] & Parameters<typeof prepareHandoff>[0]["draft"];
  handoff: Handoff;
};

/** What a person calls each part of a pull request that can move on its own. */
const _PART_NAMES: Partial<Record<keyof Handoff, string>> = {
  remote: "the remote",
  repository: "the GitHub repository",
  pushAddress: "the push address",
  base: "the base branch",
  aheadSubjects: "the commits ahead of the base",
  leftOutPaths: "the uncommitted files that stay out",
};

/** Creates a refusal that says how to get a pull request to confirm. */
function _createRefusal(
  options: Readonly<{ buildId: string; problem: string; fix?: string }>,
): Error & { fix: string } {
  const { buildId, problem, fix } = options;
  return Object.assign(new Error(problem), {
    fix:
      fix ??
      `Prepare it again with \`${buildResumeCommand(buildId)}\`, and confirm what that shows.`,
  });
}

/** Refuses a build that is not ready, and any digest but the current one. */
function _assertConfirmed(
  options: Readonly<{ record: Readonly<BuildRecord>; handoffSha256: string }>,
): void {
  const { record, handoffSha256 } = options;
  const { buildId, state } = record;
  assertBuildIsOpen(record);
  if (state !== "ready") {
    throw _createRefusal({
      buildId,
      problem: `Build ${buildId} is not ready, so it has no pull request to open.`,
      fix: `Finish it with \`${buildResumeCommand(buildId)}\`.`,
    });
  }
  if (record.handoffSha256 === undefined) {
    throw _createRefusal({
      buildId,
      problem: `Build ${buildId} has no pull request to open.`,
      fix: `See why with \`${buildResumeCommand(buildId)} --status\`.`,
    });
  }
  if (record.handoffSha256 !== handoffSha256) {
    throw _createRefusal({
      buildId,
      problem: `This digest does not match the pull request of build ${buildId}.`,
      fix: `See the current one with \`${buildResumeCommand(buildId)} --status\`.`,
    });
  }
}

/** Refuses if the same preparation now gives another pull request. */
function _assertUnchanged(
  options: Readonly<{ confirmed: Handoff; prepared: PreparedHandoff }>,
): void {
  const { confirmed, prepared } = options;
  const { offer, handoff } = prepared;
  const { buildId } = confirmed;
  if (handoff === undefined) {
    const reasons =
      offer.kind === "none"
        ? offer.reasons.map(({ reason }) => {
            return reason;
          })
        : [];
    throw _createRefusal({
      buildId,
      problem: `Build ${buildId} cannot become a pull request any more. ${reasons.join(" ")}`,
    });
  }
  if (buildSha256FromHandoff(handoff) === buildSha256FromHandoff(confirmed)) {
    return;
  }
  const names = Object.entries(_PART_NAMES).flatMap(([part, name]) => {
    const key = part as keyof Handoff;
    return JSON.stringify(handoff[key]) === JSON.stringify(confirmed[key])
      ? []
      : [name];
  });
  throw _createRefusal({
    buildId,
    problem: `The pull request of build ${buildId} is no longer the confirmed one. Changed: ${names.join(", ") || "its text"}.`,
  });
}

/** Reads the build and the saved pull request, and checks the digest. */
async function _readConfirmedBuild(
  options: Readonly<OpenPullRequestOptions>,
): Promise<ConfirmedBuild> {
  const { scope, buildId, handoffSha256 } = options;
  const build = await readBuild({ scope, buildId });
  _assertConfirmed({ record: build.record, handoffSha256 });
  const { draft } = await assertPlanPins({ scope, build: build.record });
  const savedHandoff = await readHandoff({ scope, buildId });
  if (savedHandoff.sha256 !== handoffSha256) {
    throw _createRefusal({
      buildId,
      problem: `The saved pull request of build ${buildId} was changed.`,
    });
  }
  return { build, draft, handoff: savedHandoff.handoff };
}

/** Refuses if the files, Git, the remote, or the text are not as confirmed. */
async function _assertStillConfirmed(
  options: Readonly<
    Pick<OpenPullRequestOptions, "scope" | "env" | "buildId"> & ConfirmedBuild
  >,
): Promise<void> {
  const { scope, env, buildId, build, draft, handoff } = options;
  const prepared = await prepareHandoff({
    scope,
    env,
    draft,
    build: build.record,
  }).catch((error: unknown) => {
    const problem = error instanceof Error ? error.message : String(error);
    throw _createRefusal({ buildId, problem });
  });
  _assertUnchanged({ confirmed: handoff, prepared });
}

/** Finds `git` and `gh`, before anything is changed. */
async function _findTools(
  options: Readonly<Pick<OpenPullRequestOptions, "env" | "buildId">>,
): Promise<PublishContext["tools"]> {
  const { env, buildId } = options;
  const [git, gh] = await Promise.all(
    ["git", "gh"].map((command) => {
      return findCommandPath({ command, searchPath: env["PATH"] });
    }),
  );
  if (git === undefined || gh === undefined) {
    throw _createRefusal({
      buildId,
      problem: `The command \`${git === undefined ? "git" : "gh"}\` is not on PATH.`,
      fix: "Install it, then run the same command again.",
    });
  }
  return { git, gh };
}

/** Publishes a confirmed build. The caller holds the workspace lock. */
async function _publish(
  options: Readonly<OpenPullRequestOptions>,
): Promise<FinishedBuild> {
  const { scope, buildId, signal = new AbortController().signal } = options;
  const confirmed = await _readConfirmedBuild(options);
  const { build, draft, handoff } = confirmed;
  if (scope.git.status !== "repo") {
    throw _createRefusal({
      buildId,
      problem: "This folder is no longer a Git repository.",
    });
  }
  const { pullRequestUrl } = await publishBuild({
    context: {
      ...options,
      topLevel: scope.git.topLevel,
      tools: await _findTools(options),
      build: build.record,
      handoff,
      signal,
      report: Output.progress,
    },
    assertStillConfirmed: () => {
      return _assertStillConfirmed({ ...options, ...confirmed });
    },
  });
  const { record } = await updateBuild({
    scope,
    expectedBuild: build,
    nextRecord: {
      ...build.record,
      state: "published",
      pullRequestUrl,
      updatedAt: new Date().toISOString(),
    },
  });
  Output.success(`The pull request is open: ${pullRequestUrl}`);
  return { scope, draft, record };
}

/**
 * Opens the pull request that a person confirmed by its digest.
 *
 * Under the workspace lock it checks the digest and the saved file. Before the
 * first action it also checks the working files, the branch, `HEAD`, and the
 * index, and that preparing the pull request again gives the same bytes. A
 * publication that stopped halfway goes on from there instead.
 */
export async function openPullRequest(
  options: Readonly<OpenPullRequestOptions>,
): Promise<FinishedBuild> {
  const { scope, buildId } = options;
  return withWorkspaceBuildLock({
    scope,
    buildId,
    processId: process.pid,
    run: () => {
      return _publish(options);
    },
  });
}
