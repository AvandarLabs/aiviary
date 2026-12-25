import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import { buildResumeCommand } from "../report/reportHelpers.ts";
import type { FinishedBuild } from "../runDelivery/runDelivery.types.ts";
import { assertBuildIsOpen } from "../runDelivery/savedBuildHelpers.ts";
import { assertPlanPins } from "../store/planPinHelpers.ts";
import { readBuild } from "../store/storeHelpers.ts";
import { withWorkspaceBuildLock } from "../store/workspaceLockHelpers.ts";
import type { Handoff, PreparedHandoff } from "./handoff.types.ts";
import { computeHandoffSha256, readHandoff } from "./handoffStoreHelpers.ts";
import { prepareHandoff } from "./prepareHandoff.ts";

type OpenPullRequestOptions = {
  scope: WorkspaceScope;
  env: Readonly<Record<string, string | undefined>>;
  buildId: string;
  /** Digest of the exact pull request that the person confirmed. */
  handoffSha256: string;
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
  record: Readonly<BuildRecord>,
  handoffSha256: string,
): void {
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
  if (computeHandoffSha256(handoff) === computeHandoffSha256(confirmed)) {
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

/** Refuses anything but the saved, confirmed, and still current pull request. */
async function _readConfirmedHandoff(
  options: Readonly<OpenPullRequestOptions>,
): Promise<Handoff> {
  const { scope, env, buildId, handoffSha256 } = options;
  const { record } = await readBuild({ scope, buildId });
  _assertConfirmed(record, handoffSha256);
  const { draft } = await assertPlanPins({ scope, build: record });
  const saved = await readHandoff({ scope, buildId });
  if (saved.sha256 !== handoffSha256) {
    throw _createRefusal({
      buildId,
      problem: `The saved pull request of build ${buildId} was changed.`,
    });
  }
  const prepared = await prepareHandoff({
    scope,
    env,
    draft,
    build: record,
  }).catch((error: unknown) => {
    const problem = error instanceof Error ? error.message : String(error);
    throw _createRefusal({ buildId, problem });
  });
  _assertUnchanged({ confirmed: saved.handoff, prepared });
  return saved.handoff;
}

/**
 * Opens the pull request that a person confirmed by its digest.
 *
 * Under the workspace lock it first checks the digest, the saved file, the
 * working files, the branch, `HEAD`, and the index, and that preparing it again
 * gives the same bytes. This version does not publish yet, so it then refuses.
 */
export async function openPullRequest(
  options: Readonly<OpenPullRequestOptions>,
): Promise<FinishedBuild> {
  const { scope, buildId } = options;
  return withWorkspaceBuildLock({
    scope,
    buildId,
    processId: process.pid,
    run: async () => {
      await _readConfirmedHandoff(options);
      throw _createRefusal({
        buildId,
        problem: `Build ${buildId} cannot be published by this version of Magpie.`,
        fix: `Show it with \`${buildResumeCommand(buildId)} --status\`, or end it with --close.`,
      });
    },
  });
}
