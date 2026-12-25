import { basename } from "node:path";
import type { WorkspaceScope } from "../../safety/safety.types.ts";
import type {
  PrivateRunStorage,
  PublishedManifest,
  TreeIdentity,
} from "../checkpoint.types.ts";
import { rescanWorkspace } from "../rescanHelpers.ts";
import {
  createRetainedPathTracker,
  type RetainedPathTracker,
} from "./createRetainedPathTracker.ts";
import {
  assertCapturedScopeIntact,
  assertDeclarationDigest,
  buildSortedTreeRowsFromSnapshot,
  hashTreeRows,
} from "./treeIdentityHelpers.ts";

const _RUN_DIRECTORY_NAME_PATTERN = /^run-([0-9a-f]{16,64})$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Options for constructing a read-only `TreeIdentity` scanner. */
export type TreeOptions = {
  workspace: WorkspaceScope;
  storage: Pick<PrivateRunStorage, "runDirectory" | "runDirectoryIdentity">;
  manifest: Readonly<PublishedManifest>;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  baselinePaths: ReadonlySet<string>;
  retainedTracker?: RetainedPathTracker;
};

type ScanTreeContext = {
  runId: string;
  workspace: WorkspaceScope;
  sourceMode: "git" | "plain";
  retainedTracker: RetainedPathTracker;
};

/** Validates `run-<hex>` directory basename and extracts its run ID. */
function _extractRunIdFromDirectory(runDirectory: string): string {
  const match = _RUN_DIRECTORY_NAME_PATTERN.exec(basename(runDirectory));
  if (match === null || match[1] === undefined) {
    throw new Error(
      "Invalid checkpoint run directory basename for workspace tree identity.",
    );
  }
  return match[1];
}

/** Executes one read-only workspace tree scan and returns its SHA-256 hex. */
async function _scanWorkspaceTree(
  options: Readonly<{ context: ScanTreeContext; declarationDigest: string }>,
): Promise<string> {
  const { context, declarationDigest } = options;
  assertDeclarationDigest(declarationDigest);
  if (context.retainedTracker.hasOverflowed()) {
    throw new Error("Workspace tree identity exceeded retained path limit.");
  }
  await assertCapturedScopeIntact({
    workspace: context.workspace,
    sourceMode: context.sourceMode,
  });
  const snapshot = await rescanWorkspace({
    workspace: context.workspace,
    retainedPaths: context.retainedTracker.snapshotPaths(),
  });
  await assertCapturedScopeIntact({
    workspace: context.workspace,
    sourceMode: context.sourceMode,
  });
  const rows = buildSortedTreeRowsFromSnapshot(snapshot);
  context.retainedTracker.recordSnapshot(snapshot);
  if (context.retainedTracker.hasOverflowed()) {
    throw new Error("Workspace tree identity exceeded retained path limit.");
  }
  return hashTreeRows({
    runId: context.runId,
    workspace: context.workspace,
    sourceMode: context.sourceMode,
    declarationDigest,
    rows,
  });
}

/** Validates `TreeOptions` scope consistency and manifest SHA-256 format. */
function _assertValidTreeOptions(options: Readonly<TreeOptions>): void {
  const { workspace, manifest, sourceMode } = options;
  if (
    (sourceMode === "git" && workspace.git.status !== "repo") ||
    (sourceMode === "plain" && workspace.git.status !== "none")
  ) {
    throw new Error("Captured tree scope contradicts workspace Git metadata.");
  }
  if (!_SHA256_HEX_PATTERN.test(manifest.sha256)) {
    throw new Error(
      "Captured tree identity requires a valid 64-hex manifest SHA-256.",
    );
  }
}

/**
 * Builds a read-only workspace tree identity scanner bound to one captured
 * checkpoint run, without mutating checkpoint progress snapshots, queues, or
 * deltas.
 *
 * Exposed on `Checkpoint.tree` by `capture` for freshness verification.
 */
export function createTreeIdentity(
  options: Readonly<TreeOptions>,
): TreeIdentity {
  _assertValidTreeOptions(options);
  const { workspace, storage, manifest, sourceMode, omissions, baselinePaths } =
    options;
  const runId = _extractRunIdFromDirectory(storage.runDirectory);
  const retainedTracker =
    options.retainedTracker ??
    createRetainedPathTracker({
      isCaseInsensitive: workspace.isCaseInsensitive,
      initialPaths: baselinePaths,
    });
  const scanContext: ScanTreeContext = {
    runId,
    workspace,
    sourceMode,
    retainedTracker,
  };
  return Object.freeze({
    runId,
    runDirectoryIdentity: Object.freeze({
      dev: storage.runDirectoryIdentity.dev,
      ino: storage.runDirectoryIdentity.ino,
    }),
    manifestIdentity: Object.freeze({
      dev: manifest.identity.dev,
      ino: manifest.identity.ino,
    }),
    manifestSha256: manifest.sha256,
    sourceMode,
    omissions: Object.freeze({ ...omissions }),
    scan: (declarationDigest) => {
      return _scanWorkspaceTree({ context: scanContext, declarationDigest });
    },
    getSeenPaths: () => {
      return Array.from(retainedTracker.snapshotPaths());
    },
  });
}
