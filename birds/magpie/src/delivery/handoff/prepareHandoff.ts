import { createHash } from "node:crypto";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { FrozenDraftRecord } from "../../planning/store/store.types.ts";
import { findGitMove } from "../gitState/gitMoveHelpers/gitMoveHelpers.ts";
import { readGitPins } from "../gitState/gitStateHelpers/gitStateHelpers.ts";
import type {
  BuildRecord,
  GitPins,
  TreeState,
} from "../records/delivery.types.ts";
import {
  compareWithSavedFiles,
  listPaths,
} from "../treeState/treeStateHelpers.ts";
import type {
  GitHubContext,
  Handoff,
  HandoffFiles,
  PreparedHandoff,
} from "./handoff.types.ts";
import {
  buildBranchName,
  buildHandoffBody,
  buildHandoffTitle,
} from "./handoffTextHelpers/handoffTextHelpers.ts";
import { listHandoffFiles } from "./listHandoffFiles/listHandoffFiles.ts";
import { deriveOffer } from "./offerHelpers/offerHelpers.ts";
import { createTextRedactor } from "./quoteTextHelpers/quoteTextHelpers.ts";
import { readGitHubContext } from "./readGitHubContext/readGitHubContext.ts";

type PrepareHandoffOptions = {
  scope: WorkspaceScope;
  env: Readonly<Record<string, string | undefined>>;
  draft: Readonly<Pick<FrozenDraftRecord, "spec" | "plan" | "assumptions">>;
  build: Readonly<BuildRecord>;
};

type CreateHandoffOptions = PrepareHandoffOptions & {
  git: GitHubContext;
  pins: GitPins;
  currentFiles: TreeState;
  handoffFiles: HandoffFiles;
  draftReasons: readonly string[];
};

const _MAX_LISTED_PATHS = 20;

/** Reads the files, and refuses any that the final run has not seen. */
async function _readCheckedFiles(
  options: Readonly<PrepareHandoffOptions>,
): Promise<TreeState> {
  const { files, changedPaths } = await compareWithSavedFiles(options);
  if (changedPaths.length > 0) {
    // Whoever prints or saves this error escapes it.
    const listedPaths = changedPaths.slice(0, _MAX_LISTED_PATHS).join(", ");
    throw new Error(
      `${changedPaths.length} files changed since the final run of build ${options.build.buildId}: ${listedPaths}`,
    );
  }
  return files;
}

/**
 * Reads Git with the person's settings, and refuses any move since the start.
 *
 * Returns `undefined` if the build started in a folder without Git.
 */
async function _readUnmovedGit(
  options: Readonly<PrepareHandoffOptions>,
): Promise<GitPins | undefined> {
  const { scope, env, build } = options;
  const { buildId, startGit } = build;
  if (startGit === undefined) {
    return undefined;
  }
  const pins = await readGitPins({ scope, personEnv: env });
  const move = findGitMove({ before: startGit, after: pins });
  if (move !== undefined) {
    throw new Error(
      `Git changed since build ${buildId} started. ${move.problem} ${move.fix}`,
    );
  }
  return pins;
}

/** Hashes every file of a scan, without the paths that are only missing. */
function _hashTree(files: Readonly<TreeState>): string {
  const rows = files.files.map(({ path, mode, size, sha256 }) => {
    return [path, mode, size, sha256];
  });
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** Builds the title and description from the records alone. */
function _createText(
  options: Readonly<
    PrepareHandoffOptions & {
      handoffFiles: HandoffFiles;
      draftReasons: readonly string[];
    }
  >,
): Pick<Handoff, "title" | "body"> {
  const { scope, env, draft, build, handoffFiles, draftReasons } = options;
  const guardRunIds = build.steps.flatMap((step) => {
    return step.guardRunId ?? [];
  });
  const redact = createTextRedactor({
    workspace: scope.cwd,
    topLevel: scope.git.status === "repo" ? scope.git.topLevel : undefined,
    birdHome: scope.birdHome,
    home: env["HOME"],
    recordIds: [build.buildId, build.planId, ...new Set(guardRunIds)],
  });
  return {
    title: buildHandoffTitle({ goal: draft.spec.goal, redact }),
    body: buildHandoffBody({
      build,
      draft,
      draftReasons,
      commitPaths: listPaths(handoffFiles.files),
      redact,
    }),
  };
}

/** Puts everything together that the person is going to confirm. */
function _createHandoff(options: Readonly<CreateHandoffOptions>): Handoff {
  const { build, draft, git, pins, handoffFiles, draftReasons } = options;
  const { branch, head, remote, repository, pushAddress, base } = git;
  if (
    branch === undefined ||
    head === undefined ||
    remote === undefined ||
    repository === undefined ||
    base === undefined
  ) {
    throw new Error(`Git does not say where build ${build.buildId} can go.`);
  }
  return {
    version: 1,
    buildId: build.buildId,
    ..._createText(options),
    isDraft: draftReasons.length > 0,
    draftReasons: [...draftReasons],
    remote,
    repository,
    ...(pushAddress === undefined ? {} : { pushAddress }),
    base,
    branch: buildBranchName({
      goal: draft.spec.goal,
      buildId: build.buildId,
    }),
    head,
    aheadSubjects: git.aheadSubjects,
    ...handoffFiles,
    startBranch: branch,
    indexSha256: pins.indexSha256,
    treeSha256: _hashTree(options.currentFiles),
  };
}

/**
 * Decides what can be offered now, and prepares the exact pull request.
 *
 * It only reads, without the network, `gh`, or a model. The same files, Git
 * state, and records always give the same result. It throws if the files or Git
 * are not those of the final run.
 */
export async function prepareHandoff(
  options: Readonly<PrepareHandoffOptions>,
): Promise<PreparedHandoff> {
  const { scope, env, draft, build } = options;
  const currentFiles = await _readCheckedFiles(options);
  const pins = await _readUnmovedGit(options);
  const git = await readGitHubContext({ scope, env, build, pins });
  const handoffFiles: HandoffFiles =
    pins === undefined
      ? { files: [], leftOutPaths: [], mixedPaths: [] }
      : await listHandoffFiles({
          scope,
          env,
          build,
          files: currentFiles,
          pins,
        });
  const offer = deriveOffer({ build, draft, git, files: handoffFiles });
  if (offer.kind === "none" || pins === undefined) {
    return { offer };
  }
  return {
    offer,
    handoff: _createHandoff({
      ...options,
      git,
      pins,
      currentFiles,
      handoffFiles,
      draftReasons: offer.kind === "draft" ? offer.reasons : [],
    }),
  };
}
