import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type {
  ExtensionContext,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type { PlanningGuardRuntime } from "../../guards/bindGuards/bindGuards.types.ts";
import {
  readContextCwd,
  readContextMode,
} from "../../guards/bindGuards/createRun/runTimerHelpers.ts";
import { revalidateAfterWait } from "../../guards/bindGuards/toolCallHelpers/toolGateHelpers.ts";
import {
  assertWorkspaceCwdIntact,
  isProtectedWorkspacePathOrIdentity,
  type NestedRepoChecker,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { assertCapturedScopeIntact } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import {
  areIdentitiesEqual,
  arePathsEqual,
  isPathWithin,
} from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  Workspace,
} from "../../guards/safety/safety.types.ts";
import { assertBirdHomeIntact } from "../sharedHelpers/birdHomeHelpers.ts";
import type { CheckPlanningLivenessOptions } from "./readPolicy.types.ts";

/**
 * Checks ownership, runtime, settling, cancel, budget, and planning policy
 * state, returning a block outcome when execution must not proceed.
 */
export function checkPlanningLiveness(
  options: Readonly<CheckPlanningLivenessOptions>,
): ToolCallEventResult | undefined {
  const {
    toolContext,
    run,
    ctx: context,
    planning,
    expectedWorkspace,
  } = options;
  const afterWait = revalidateAfterWait({ toolContext, run, ctx: context });
  if (afterWait !== undefined) {
    return afterWait;
  }
  if (run.isSettling()) {
    return {
      block: true,
      reason: "Magpie blocked tool execution while the run is settling.",
    };
  }
  if (run.getEvidenceSignal().aborted) {
    return { block: true, reason: "Blocked: run was cancelled." };
  }
  if (readContextMode(context) !== "rpc") {
    return {
      block: true,
      reason: "Blocked: planning mode requires RPC execution.",
    };
  }
  if (
    !planning.isReady() ||
    planning.getWorkspace() !== expectedWorkspace ||
    planning.getRunPromptOrdinal(run) === undefined
  ) {
    return {
      block: true,
      reason: "Blocked: planning read-only policy is inactive.",
    };
  }
  return undefined;
}

/** Verifies live `ctx.cwd`, Git/plain scope, and bird-home identity. */
export async function assertPlanningScopeLive(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionContext;
    planning: PlanningGuardRuntime;
  }>,
): Promise<void> {
  const { workspace, ctx: context, planning } = options;
  const rawCwd = readContextCwd(context);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    throw new Error("Working directory is unavailable for planning read.");
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  if (canonicalCwd !== workspace.cwd || readContextCwd(context) !== rawCwd) {
    throw new Error("Working directory drifted from pinned planning root.");
  }
  const sourceMode = workspace.git.status === "repo" ? "git" : "plain";
  await assertCapturedScopeIntact({
    workspace,
    sourceMode,
    gitEnv: planning.gitEnv,
  });
  await assertBirdHomeIntact(workspace);
}

/** Verifies one existing parent directory during safe component walking. */
export async function assertSafeReadParent(
  options: Readonly<{
    workspace: Workspace;
    parentPath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const { workspace, parentPath, nestedRepoChecker } = options;
  const stats = await lstat(parentPath, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Planning read parent must be a real directory.");
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: parentPath,
      identity,
    })
  ) {
    throw new Error("Planning read parent resides in a protected location.");
  }
  if (await nestedRepoChecker.isNestedRepo(parentPath)) {
    throw new Error("Planning read parent resides in a nested repository.");
  }
  if ((await realpath(parentPath)) !== parentPath) {
    throw new Error("Planning read parent canonical path drifted.");
  }
}

type WalkPlanningParentsOptions = {
  workspace: Workspace;
  parentSegments: readonly string[];
  nestedRepoChecker: NestedRepoChecker;
  checkLiveness: () => ToolCallEventResult | undefined;
};

/** Walks parent segments sequentially, rechecking liveness after every step. */
export async function walkPlanningParents(
  options: Readonly<WalkPlanningParentsOptions>,
): Promise<ToolCallEventResult | undefined> {
  const { workspace, parentSegments, nestedRepoChecker, checkLiveness } =
    options;
  const stepParent = async (
    index: number,
    currentPath: string,
  ): Promise<ToolCallEventResult | undefined> => {
    const segment = parentSegments[index];
    if (segment === undefined) {
      return undefined;
    }
    const nextPath = join(currentPath, segment);
    await assertSafeReadParent({
      workspace,
      parentPath: nextPath,
      nestedRepoChecker,
    });
    const livenessBlock = checkLiveness();
    if (livenessBlock !== undefined) {
      return livenessBlock;
    }
    return stepParent(index + 1, nextPath);
  };
  return stepParent(0, workspace.cwd);
}

/** Checks whether a canonical leaf lies strictly inside `workspace.cwd`. */
export function isStrictLeafInsideWorkspace(
  options: Readonly<{
    workspace: Workspace;
    leafPath: string;
    canonicalPath: string;
  }>,
): boolean {
  const { workspace, leafPath, canonicalPath } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  return (
    canonicalPath === leafPath &&
    isPathWithin({
      parent: workspace.cwd,
      child: canonicalPath,
      isCaseInsensitive,
    }) &&
    !arePathsEqual({
      left: workspace.cwd,
      right: canonicalPath,
      isCaseInsensitive,
    })
  );
}

/** Validates leaf `lstat`, `realpath`, protection, and containment. */
export async function inspectSafeReadLeaf(
  options: Readonly<{ workspace: Workspace; leafPath: string }>,
): Promise<
  | { ok: true; canonicalPath: string; identity: FileIdentity }
  | { ok: false; reason: string }
> {
  const { workspace, leafPath } = options;
  const leafStats: BigIntStats = await lstat(leafPath, { bigint: true });
  if (
    leafStats.isSymbolicLink() ||
    !leafStats.isFile() ||
    leafStats.nlink !== 1n
  ) {
    return {
      ok: false,
      reason:
        "Blocked planning read: target must be a single-link regular file.",
    };
  }
  const identity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: leafPath,
      identity,
    })
  ) {
    return {
      ok: false,
      reason: "Blocked planning read: target resides in a protected location.",
    };
  }
  const canonicalPath = await realpath(leafPath);
  return isStrictLeafInsideWorkspace({ workspace, leafPath, canonicalPath })
    ? { ok: true, canonicalPath, identity }
    : {
        ok: false,
        reason:
          "Blocked planning read: target canonical path disagrees with workspace location.",
      };
}

type VerifyPiReadAgreementOptions = {
  workspace: Workspace;
  rawPath: string;
  expectedPath: string;
  expectedIdentity: FileIdentity;
  planning: PlanningGuardRuntime;
};

/** Verifies `makeWorkspacePathFromInput` in `pi-read` mode agrees fully. */
export async function verifyPiReadAgreement(
  options: Readonly<VerifyPiReadAgreementOptions>,
): Promise<string | undefined> {
  const { workspace, rawPath, expectedPath, expectedIdentity, planning } =
    options;
  const resolved = await planning.makeWorkspacePathFromInputFn({
    workspace,
    rawPath,
    mode: "pi-read",
    baseDir: workspace.cwd,
  });
  if (!resolved.ok) {
    return `Blocked planning read: ${resolved.reason}`;
  }
  if (resolved.protectedReason !== undefined) {
    return `Blocked planning read: ${resolved.protectedReason}`;
  }
  const { target } = resolved;
  const agrees =
    target.exists &&
    target.isFile &&
    !target.isDirectory &&
    !target.isSymlink &&
    target.isWithinWorkspace &&
    target.isLexicallyWithinWorkspace &&
    target.canonicalPath === expectedPath &&
    areIdentitiesEqual({ left: target.identity, right: expectedIdentity });
  return agrees
    ? undefined
    : "Blocked planning read: pi-read resolution disagreed on file identity or containment.";
}

type VerifyPostWaitFileIdentityOptions = {
  workspace: Workspace;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  expectedPath: string;
  expectedIdentity: FileIdentity;
};

/** Rechecks live `ctx.cwd`, bird home, and leaf identity after all waits. */
export async function verifyPostWaitFileIdentity(
  options: Readonly<VerifyPostWaitFileIdentityOptions>,
): Promise<string | undefined> {
  const {
    workspace,
    ctx: context,
    planning,
    expectedPath,
    expectedIdentity,
  } = options;
  const rawCwd = readContextCwd(context);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return "Blocked planning read: working directory became unavailable.";
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  if (canonicalCwd !== workspace.cwd) {
    return "Blocked planning read: working directory drifted during admission.";
  }
  await assertWorkspaceCwdIntact(workspace);
  await assertBirdHomeIntact(workspace);
  const liveStats = await lstat(expectedPath, { bigint: true });
  const liveCanonical = await realpath(expectedPath);
  const unchanged =
    readContextCwd(context) === rawCwd &&
    !liveStats.isSymbolicLink() &&
    liveStats.isFile() &&
    liveStats.nlink === 1n &&
    liveCanonical === expectedPath &&
    areIdentitiesEqual({
      left: { dev: liveStats.dev, ino: liveStats.ino },
      right: expectedIdentity,
    });
  return unchanged
    ? undefined
    : "Blocked planning read: target changed while awaiting admission.";
}
