import { assertCapturedScopeIntact } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import {
  assertPlanTargets,
  scanPlanTree,
} from "../workspace/workspaceHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PlanDeclarations,
  RevalidateWorkspaceOptions,
  StoredTreeBinding,
} from "./store.types.ts";
import { NEW_RUN_REMEDY } from "./store.constants.ts";
import {
  assertScopeMatchesPlanCwd,
  declarationsToSelection,
} from "./storeSemanticsHelpers.ts";

/** Verifies live `scope` matches saved tree mode and Git roots/identities. */
function _assertScopeMatchesSavedTree(
  options: Readonly<{
    scope: WorkspaceScope;
    tree: Readonly<StoredTreeBinding>;
  }>,
): "git" | "plain" {
  assertScopeMatchesPlanCwd(options);
  const { scope, tree } = options;
  if (scope.git.status === "error") {
    throw new Error(`${scope.git.reason} ${NEW_RUN_REMEDY}`);
  }
  const liveMode = scope.git.status === "repo" ? "git" : "plain";
  if (liveMode !== tree.sourceMode) {
    throw new Error(
      `Workspace scope mode drifted from pinned planning tree. ${NEW_RUN_REMEDY}`,
    );
  }
  if (liveMode === "git" && scope.git.status === "repo") {
    const liveGit = {
      topLevel: scope.git.topLevel,
      gitDir: scope.git.gitDir,
      gitCommonDir: scope.git.gitCommonDir,
      identities: scope.gitIdentities.map(
        createDecimalIdentityFromFileIdentity,
      ),
    };
    if (JSON.stringify(liveGit) !== JSON.stringify(tree.git)) {
      throw new Error(
        `Workspace Git roots or identities drifted from pinned plan. ${NEW_RUN_REMEDY}`,
      );
    }
  }
  return liveMode;
}

/** Revalidates an optional pinned historical baseline against live files. */
async function _revalidateOptionalBaseline(
  options: Readonly<{
    scope: WorkspaceScope;
    declarations: Readonly<PlanDeclarations>;
    baseline: Readonly<Baseline> | undefined;
    io: EffectivePlanStoreIo;
    gitEnv?: Record<string, string>;
  }>,
): Promise<void> {
  if (options.baseline === undefined) {
    return;
  }
  const selection = declarationsToSelection(options.declarations);
  try {
    await loadBaseline({
      scope: options.scope,
      selection,
      sourceId: options.baseline.sourceId,
      expected: options.baseline,
      io: options.io,
      gitEnv: options.gitEnv,
    });
  } catch (error: unknown) {
    throw new Error(
      `Pinned historical baseline failed revalidation. ${NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
}

/**
 * Revalidates cwd, scope, retained tree digest, optional target files, and
 * optional pinned historical evidence-ledger baseline against the live tree.
 */
export async function revalidateWorkspaceAndBaseline(
  options: Readonly<RevalidateWorkspaceOptions>,
): Promise<void> {
  const sourceMode = _assertScopeMatchesSavedTree({
    scope: options.scope,
    tree: options.tree,
  });
  await assertCapturedScopeIntact({
    workspace: options.scope,
    sourceMode,
    gitEnv: options.gitEnv,
  });
  const freshTree = await scanPlanTree({
    scope: options.scope,
    runId: options.runId,
    declarationDigest: options.declarations.declarationDigest,
    retainedPaths: options.tree.initialPaths,
    gitEnv: options.gitEnv,
  });
  if (
    freshTree.digest !== options.tree.digest ||
    JSON.stringify(freshTree.initialPaths) !==
      JSON.stringify(options.tree.initialPaths) ||
    JSON.stringify(freshTree.presentPaths) !==
      JSON.stringify(options.tree.presentPaths)
  ) {
    throw new Error(
      `Workspace tree drifted from pinned planning digest. ${NEW_RUN_REMEDY}`,
    );
  }
  if (options.targetFiles !== undefined && options.targetFiles.length > 0) {
    await assertPlanTargets({
      scope: options.scope,
      files: options.targetFiles,
      gitEnv: options.gitEnv,
    });
  }
  await _revalidateOptionalBaseline({
    scope: options.scope,
    declarations: options.declarations,
    baseline: options.baseline,
    io: options.io,
    gitEnv: options.gitEnv,
  });
}
