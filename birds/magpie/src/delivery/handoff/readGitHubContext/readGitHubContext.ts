import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import {
  listGitEntries,
  readGitText,
} from "../../gitState/gitCommandHelpers.ts";
import type { GitReadOptions } from "../../gitState/gitCommandHelpers.ts";
import type { BuildRecord, GitPins } from "../../records/delivery.types.ts";
import { findCommandPath } from "../findCommandPath.ts";
import {
  parseGitHubRepository,
  removeCredentials,
} from "../gitHubAddressHelpers/gitHubAddressHelpers.ts";
import type { GitHubContext } from "../handoff.types.ts";

const _DEFAULT_REMOTE = "origin";

type ReadOptions = Omit<GitReadOptions, "gitEnv"> &
  Required<Pick<GitReadOptions, "personEnv">>;

/**
 * Chooses the remote: the asked one, else the one that the branch follows, else
 * the only one, else `origin`.
 */
async function _chooseRemote(
  options: Readonly<
    ReadOptions & {
      requestedRemote: string | undefined;
      branch: string | undefined;
    }
  >,
): Promise<string | undefined> {
  const { requestedRemote, branch } = options;
  if (requestedRemote !== undefined) {
    return requestedRemote;
  }
  const followedRemote =
    branch === undefined
      ? undefined
      : await readGitText({
          ...options,
          gitArguments: ["config", "--get", `branch.${branch}.remote`],
        });
  // A branch that follows a local one has the remote `.`.
  if (followedRemote !== undefined && followedRemote !== ".") {
    return followedRemote;
  }
  const text = await readGitText({ ...options, gitArguments: ["remote"] });
  const remotes = (text ?? "").split("\n").filter(Boolean);
  if (remotes.length === 1) {
    return remotes[0];
  }
  return remotes.includes(_DEFAULT_REMOTE) ? _DEFAULT_REMOTE : undefined;
}

/**
 * Reads the GitHub repository of a remote, and any other place it pushes to.
 */
export async function readRemoteFacts(
  options: Readonly<ReadOptions & { remote: string }>,
): Promise<
  Pick<
    GitHubContext,
    "remote" | "repository" | "pushAddress" | "isPushedToFork"
  >
> {
  const { remote } = options;
  const address = await readGitText({
    ...options,
    gitArguments: ["config", "--get", `remote.${remote}.url`],
  });
  const repository =
    address === undefined ? undefined : parseGitHubRepository(address);
  if (repository === undefined) {
    return { remote };
  }
  const text = await readGitText({
    ...options,
    gitArguments: ["remote", "get-url", "--push", "--all", "--", remote],
  });
  const pushAddresses = (text ?? "").split("\n").filter(Boolean);
  const pushedRepositories = pushAddresses.map((pushAddress) => {
    return parseGitHubRepository(pushAddress)?.toLowerCase();
  });
  const isSameRepository = (pushed: string | undefined): boolean => {
    return pushed === repository.toLowerCase();
  };
  if (pushedRepositories.every(isSameRepository)) {
    return { remote, repository };
  }
  // An address that is not on GitHub can still lead there, like an SSH alias.
  const isPushedToFork =
    !pushedRepositories.includes(undefined) &&
    !pushedRepositories.some(isSameRepository);
  return {
    remote,
    repository,
    pushAddress: pushAddresses.map(removeCredentials).join(", "),
    ...(isPushedToFork ? { isPushedToFork } : {}),
  };
}

/**
 * Finds the base branch if this repository has a copy of it.
 *
 * Only the exact name of a branch counts. `main~1` also leads to a commit, but
 * GitHub would refuse it after the push.
 */
async function _readBase(
  options: Readonly<
    ReadOptions & { remote: string; requestedBase: string | undefined }
  >,
): Promise<string | undefined> {
  const { remote, requestedBase } = options;
  const prefix = `refs/remotes/${remote}/`;
  const defaultRef =
    requestedBase === undefined
      ? await readGitText({
          ...options,
          gitArguments: ["symbolic-ref", "--quiet", `${prefix}HEAD`],
        })
      : undefined;
  const base =
    requestedBase ??
    (defaultRef?.startsWith(prefix) === true
      ? defaultRef.slice(prefix.length)
      : undefined);
  if (base === undefined || base === "HEAD") {
    return undefined;
  }
  const answer = await readGitText({
    ...options,
    gitArguments: ["show-ref", "--verify", "--quiet", `${prefix}${base}`],
  });
  return answer === undefined ? undefined : base;
}

/** Lists the first lines of commits that the pull request would also hold. */
async function _listAheadSubjects(
  options: Readonly<
    ReadOptions & { remote: string; base: string; head: string }
  >,
): Promise<string[]> {
  const { remote, base, head } = options;
  return listGitEntries({
    ...options,
    gitArguments: [
      "log",
      "-z",
      "--no-show-signature",
      "--encoding=UTF-8",
      "--format=%s",
      `refs/remotes/${remote}/${base}..${head}`,
      "--",
    ],
  });
}

/**
 * Reads what a pull request needs to know about the repository.
 *
 * It uses the person's own Git settings and no network, and never runs `gh`.
 * `pins` is missing for a folder that is not a repository.
 */
export async function readGitHubContext(
  options: Readonly<{
    scope: WorkspaceScope;
    env: Readonly<Record<string, string | undefined>>;
    build: Readonly<Pick<BuildRecord, "base" | "remote">>;
    pins: Readonly<GitPins> | undefined;
  }>,
): Promise<GitHubContext> {
  const { scope, env, build, pins } = options;
  const ghPath = await findCommandPath({
    command: "gh",
    searchPath: env["PATH"],
  });
  const hasGh = ghPath !== undefined;
  if (pins === undefined || scope.git.status !== "repo") {
    return { hasRepository: false, aheadSubjects: [], hasGh };
  }
  const { branch, head } = pins;
  const readOptions = { scope, topLevel: scope.git.topLevel, personEnv: env };
  const remote = await _chooseRemote({
    ...readOptions,
    requestedRemote: build.remote,
    branch,
  });
  const facts =
    remote === undefined
      ? {}
      : await readRemoteFacts({ ...readOptions, remote });
  const base =
    remote === undefined || facts.repository === undefined
      ? undefined
      : await _readBase({ ...readOptions, remote, requestedBase: build.base });
  return {
    hasRepository: true,
    branch,
    head,
    ...facts,
    base,
    aheadSubjects:
      remote === undefined || base === undefined || head === undefined
        ? []
        : await _listAheadSubjects({ ...readOptions, remote, base, head }),
    hasGh,
  };
}
