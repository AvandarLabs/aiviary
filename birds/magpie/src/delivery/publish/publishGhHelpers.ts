import { z } from "zod";
import type { PublishContext } from "./publish.types.ts";
import { PULL_REQUEST_URL_SCHEMA } from "./publicationSchemas.ts";
import { writePublishFile } from "./publicationStoreHelpers.ts";
import {
  buildManualFix,
  createCommandStop,
  createPublishStop,
} from "./publishStopHelpers.ts";
import { runPublishCommand } from "./runPublishCommand.ts";

/** What `gh pr list --json` prints. */
const _OPEN_PULL_REQUESTS_SCHEMA = z.array(
  z.object({
    url: PULL_REQUEST_URL_SCHEMA,
    baseRefName: z.string(),
    headRefOid: z.string(),
  }),
);

type OpenPullRequest = z.infer<typeof _OPEN_PULL_REQUESTS_SCHEMA>[number];

const _GH_ADVICE =
  "Repair what gh reported above. `gh auth status` shows whether you are logged in.";

/** Asks GitHub for the open pull requests from the new branch. */
async function _listOpenPullRequests(
  context: Readonly<PublishContext>,
): Promise<OpenPullRequest[]> {
  const { repository, branch } = context.handoff;
  const result = await runPublishCommand({
    context,
    tool: "gh",
    args: [
      "pr",
      "list",
      "--repo",
      repository,
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "url,baseRefName,headRefOid",
    ],
    isCapturing: true,
  });
  const createStop = (): Error => {
    return createCommandStop({
      context,
      name: "gh pr list",
      result,
      advice: _GH_ADVICE,
    });
  };
  if (result.exitCode !== 0) {
    throw createStop();
  }
  try {
    return _OPEN_PULL_REQUESTS_SCHEMA.parse(JSON.parse(result.stdout));
  } catch (error: unknown) {
    throw Object.assign(createStop(), {
      message: "`gh pr list` printed something that Magpie cannot read.",
      cause: error,
    });
  }
}

/**
 * Finds the pull request that an earlier, interrupted run already opened.
 *
 * It must hold our commit and lead into the confirmed base. Any other open one
 * from this branch stops the publication, so there is never a second one.
 */
export async function findOwnPullRequest(
  options: Readonly<{ context: PublishContext; sha: string }>,
): Promise<string | undefined> {
  const { context, sha } = options;
  const { branch, base } = context.handoff;
  const openPullRequests = await _listOpenPullRequests(context);
  const ownPullRequest = openPullRequests.find((pullRequest) => {
    return pullRequest.headRefOid === sha && pullRequest.baseRefName === base;
  });
  if (ownPullRequest !== undefined || openPullRequests.length === 0) {
    return ownPullRequest?.url;
  }
  const urls = openPullRequests.map((pullRequest) => {
    return pullRequest.url;
  });
  throw createPublishStop({
    problem: `Another pull request from ${branch} is already open: ${urls.join(", ")}. It holds another commit or leads into another base.`,
    fix: buildManualFix({
      context,
      advice: "Look at it, and use or close it yourself.",
    }),
  });
}

/** Finds the address of the new pull request in what `gh` printed. */
function _findUrl(stdout: string): string | undefined {
  return stdout.split(/\s+/).findLast((word) => {
    return PULL_REQUEST_URL_SCHEMA.safeParse(word).success;
  });
}

/** Builds the arguments that open exactly the confirmed pull request. */
function _buildCreateArguments(
  options: Readonly<{
    handoff: Readonly<PublishContext["handoff"]>;
    bodyPath: string;
  }>,
): string[] {
  const { handoff, bodyPath } = options;
  const { repository, branch, base, title, isDraft } = handoff;
  return [
    "pr",
    "create",
    "--repo",
    repository,
    "--head",
    branch,
    "--base",
    base,
    "--title",
    title,
    "--body-file",
    bodyPath,
    ...(isDraft ? ["--draft"] : []),
  ];
}

/** Opens the pull request, and returns its address. */
export async function createPullRequest(
  options: Readonly<{ context: PublishContext; sha: string }>,
): Promise<string> {
  const { context } = options;
  const { scope, handoff } = context;
  const bodyPath = await writePublishFile({
    scope,
    buildId: handoff.buildId,
    fileName: "pull-request.md",
    text: handoff.body,
  });
  const result = await runPublishCommand({
    context,
    tool: "gh",
    args: _buildCreateArguments({ handoff, bodyPath }),
    isCapturing: true,
  });
  if (result.exitCode !== 0) {
    throw createCommandStop({
      context,
      name: "gh pr create",
      result,
      advice: `${_GH_ADVICE} The next run first looks for a pull request that was opened anyway.`,
    });
  }
  const url = _findUrl(result.stdout) ?? (await findOwnPullRequest(options));
  if (url === undefined) {
    throw createCommandStop({
      context,
      name: "gh pr create",
      result,
      advice: "gh did not say where the pull request is.",
    });
  }
  return url;
}
