import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import type { FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type {
  AdmittedPlanningRead,
  PlanningGuardRuntime,
} from "../../guards/bindGuards/bindGuards.types.ts";
import { readContextCwd } from "../../guards/bindGuards/createRun/runTimerHelpers.ts";
import { MAX_CHECKPOINT_BYTES } from "../../guards/checkpoint/checkpoint.types.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  isProtectedWorkspacePathOrIdentity,
  type NestedRepoChecker,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  Workspace,
} from "../../guards/safety/safety.types.ts";
import {
  assertSafeReadParent,
  isStrictLeafInsideWorkspace,
} from "../readPolicy/readPolicyPathHelpers.ts";
import { assertBirdHomeIntact } from "../sharedHelpers/birdHomeHelpers.ts";

type VerifyOpenedHandleOptions = {
  fileHandle: FileHandle;
  workspace: Workspace;
  ctx: ExtensionToolContext;
  planning: PlanningGuardRuntime;
  admitted: AdmittedPlanningRead;
  assertLive: () => void;
};

/** Walks parent segments sequentially, validating safety and liveness. */
async function _assertSafeParentChainLive(
  options: Readonly<{
    workspace: Workspace;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
    assertLive: () => void;
  }>,
): Promise<void> {
  const { workspace, parentSegments, nestedRepoChecker, assertLive } = options;
  const step = async (index: number, currentPath: string): Promise<void> => {
    const segment = parentSegments[index];
    if (segment === undefined) {
      return;
    }
    const nextPath = join(currentPath, segment);
    await assertSafeReadParent({
      workspace,
      parentPath: nextPath,
      nestedRepoChecker,
    });
    assertLive();
    return step(index + 1, nextPath);
  };
  await step(0, workspace.cwd);
}

/** Verifies `ctx.cwd`, workspace root, bird home, and parent directories. */
async function _verifyLiveCwdAndParents(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
    assertLive: () => void;
  }>,
): Promise<string> {
  const {
    workspace,
    ctx: context,
    planning,
    parentSegments,
    nestedRepoChecker,
  } = options;
  const rawCwd = readContextCwd(context);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    throw new Error("Blocked planning read: working directory is unavailable.");
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  options.assertLive();
  if (canonicalCwd !== workspace.cwd || readContextCwd(context) !== rawCwd) {
    throw new Error("Blocked planning read: working directory drifted.");
  }
  await assertWorkspaceCwdIntact(workspace);
  await assertBirdHomeIntact(workspace);
  await _assertSafeParentChainLive({
    workspace,
    parentSegments,
    nestedRepoChecker,
    assertLive: options.assertLive,
  });
  return rawCwd;
}

/** Verifies `fstat` regular type, single link, size cap, and identity. */
function _assertHandleStatsMatchAdmission(
  options: Readonly<{
    openedStats: BigIntStats;
    workspace: Workspace;
    admitted: Readonly<AdmittedPlanningRead>;
  }>,
): void {
  const { openedStats, workspace, admitted } = options;
  if (
    openedStats.isSymbolicLink() ||
    !openedStats.isFile() ||
    openedStats.nlink !== 1n
  ) {
    throw new Error(
      "Blocked planning read: opened target is not a single-link regular file.",
    );
  }
  if (
    openedStats.size < 0n ||
    openedStats.size > BigInt(MAX_CHECKPOINT_BYTES)
  ) {
    throw new Error(
      "Blocked planning read: target exceeds planning file size limit.",
    );
  }
  const openedIdentity: FileIdentity = {
    dev: openedStats.dev,
    ino: openedStats.ino,
  };
  if (
    !areIdentitiesEqual({ left: openedIdentity, right: admitted.identity }) ||
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: admitted.canonicalPath,
      identity: openedIdentity,
    })
  ) {
    throw new Error(
      "Blocked planning read: opened file identity disagreed with admission.",
    );
  }
}

/** Rechecks tracked/untracked eligibility after the admitted leaf is opened. */
async function _assertPresentEligibility(
  options: Readonly<VerifyOpenedHandleOptions>,
): Promise<void> {
  const { planning, workspace, admitted, assertLive } = options;
  const enumeration = await planning.enumerateDetailedFn({
    workspace,
    gitEnv: planning.gitEnv,
  });
  assertLive();
  if (
    !enumeration.paths.includes(admitted.rawPath) ||
    enumeration.absentPaths.has(admitted.rawPath)
  ) {
    throw new Error(
      "Blocked planning read: file is not an eligible present workspace file.",
    );
  }
}

/** Verifies the named leaf still matches the handle and checked cwd. */
async function _assertLiveLeafMatchesHandle(
  options: Readonly<
    VerifyOpenedHandleOptions & {
      openedStats: BigIntStats;
      liveRawCwd: string;
    }
  >,
): Promise<void> {
  const {
    admitted,
    workspace,
    ctx: context,
    openedStats,
    liveRawCwd,
    assertLive,
  } = options;
  const liveLeafStats = await lstat(admitted.canonicalPath, { bigint: true });
  const liveCanonicalPath = await realpath(admitted.canonicalPath);
  assertLive();
  const matchesLiveLeaf =
    readContextCwd(context) === liveRawCwd &&
    isStrictLeafInsideWorkspace({
      workspace,
      leafPath: admitted.canonicalPath,
      canonicalPath: liveCanonicalPath,
    }) &&
    !liveLeafStats.isSymbolicLink() &&
    liveLeafStats.isFile() &&
    liveLeafStats.nlink === 1n &&
    areIdentitiesEqual({
      left: { dev: liveLeafStats.dev, ino: liveLeafStats.ino },
      right: { dev: openedStats.dev, ino: openedStats.ino },
    });
  if (!matchesLiveLeaf) {
    throw new Error(
      "Blocked planning read: target containment or identity changed on open.",
    );
  }
}

/** Rechecks eligibility, fresh parents, handle identity, and the live leaf. */
async function _verifyOpenedHandleBeforeRead(
  options: Readonly<VerifyOpenedHandleOptions>,
): Promise<BigIntStats> {
  const {
    fileHandle,
    workspace,
    ctx: context,
    planning,
    admitted,
    assertLive,
  } = options;
  const beforeStats = await fileHandle.stat({ bigint: true });
  assertLive();
  _assertHandleStatsMatchAdmission({
    openedStats: beforeStats,
    workspace,
    admitted,
  });
  await _assertPresentEligibility(options);
  const liveRawCwd = await _verifyLiveCwdAndParents({
    workspace,
    ctx: context,
    planning,
    parentSegments: admitted.segments.slice(0, -1),
    nestedRepoChecker: createNestedRepoChecker(planning.gitEnv),
    assertLive,
  });
  const openedStats = await fileHandle.stat({ bigint: true });
  assertLive();
  _assertHandleStatsMatchAdmission({ openedStats, workspace, admitted });
  await _assertLiveLeafMatchesHandle({ ...options, openedStats, liveRawCwd });
  return openedStats;
}

/** Wraps non-abort verification failures as sanitized blocked-read errors. */
function _toBlockedPlanningReadError(error: unknown): Error {
  if (error instanceof Error) {
    if (
      error.message === "Operation aborted" ||
      error.message.startsWith("Blocked planning read:")
    ) {
      return error;
    }
    return new Error(`Blocked planning read: ${error.message}`, {
      cause: error,
    });
  }
  return new Error(
    "Blocked planning read: target file verification could not be completed.",
    { cause: error },
  );
}

/** Opens `targetPath` strictly with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. */
async function _openNoFollowHandle(
  options: Readonly<{ openReadFileFn: typeof open; targetPath: string }>,
): Promise<FileHandle> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  try {
    return await options.openReadFileFn(options.targetPath, openFlags);
  } catch (error: unknown) {
    throw new Error(
      "Blocked planning read: unable to open verified single-link regular file.",
      { cause: error },
    );
  }
}

/** Opens the admitted leaf with `O_NOFOLLOW | O_NONBLOCK` and verifies it. */
export async function openVerifiedPlanningReadHandle(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    admitted: Readonly<AdmittedPlanningRead>;
    assertLive: () => void;
  }>,
): Promise<{ fileHandle: FileHandle; openedStats: BigIntStats }> {
  const { workspace, ctx: context, planning, admitted, assertLive } = options;
  const nestedRepoChecker = createNestedRepoChecker(planning.gitEnv);
  try {
    await _verifyLiveCwdAndParents({
      workspace,
      ctx: context,
      planning,
      parentSegments: admitted.segments.slice(0, -1),
      nestedRepoChecker,
      assertLive,
    });
  } catch (error: unknown) {
    throw _toBlockedPlanningReadError(error);
  }
  const fileHandle = await _openNoFollowHandle({
    openReadFileFn: planning.openReadFileFn,
    targetPath: admitted.canonicalPath,
  });
  try {
    const openedStats = await _verifyOpenedHandleBeforeRead({
      ...options,
      fileHandle,
    });
    return { fileHandle, openedStats };
  } catch (error: unknown) {
    await fileHandle.close().catch(() => {
      return undefined;
    });
    throw _toBlockedPlanningReadError(error);
  }
}
