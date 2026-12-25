import { readCheckpointManifest } from "../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import { makeEffectiveLedgerIo } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { assertPrivateBaselineDirectoryChain } from "../../planning/baseline/baselineFileHelpers.ts";
import type { TreeFile } from "../records/delivery.types.ts";

/**
 * Reads which files a step started from, as its own snapshot lists them.
 *
 * A step without checks has no ledger, so this is all that its child recorded.
 */
export async function readStepSnapshotFiles(
  options: Readonly<{ scope: WorkspaceScope; guardRunId: string }>,
): Promise<TreeFile[]> {
  const { scope, guardRunId } = options;
  const { runDirectory } = await assertPrivateBaselineDirectoryChain({
    scope,
    sourceId: guardRunId,
    io: makeEffectiveLedgerIo(),
  });
  const manifest = await readCheckpointManifest(runDirectory);
  if (manifest.cwd !== scope.cwd) {
    throw new Error("The snapshot of the step belongs to another folder.");
  }
  return manifest.entries.flatMap((entry) => {
    if (entry.status === "absent") {
      return [];
    }
    const { path, mode, size, sha256 } = entry;
    return [{ path, mode, size, sha256 }];
  });
}
