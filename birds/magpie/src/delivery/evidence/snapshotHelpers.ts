import type {
  CheckpointManifest,
  ManifestPresentEntry,
} from "../../guards/checkpoint/checkpoint.types.ts";
import { readCheckpointManifest } from "../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import {
  makeEffectiveLedgerIo,
  type EffectiveLedgerIo,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { assertPrivateBaselineDirectoryChain } from "../../planning/baseline/baselineFileHelpers.ts";

/** Opens the snapshot that one guard run took of this workspace. */
export async function openSnapshot(
  options: Readonly<{
    scope: WorkspaceScope;
    guardRunId: string;
    /** Names the run in the error for a snapshot of another folder. */
    label: "start" | "step" | "fix";
    io?: EffectiveLedgerIo;
  }>,
): Promise<{ runDirectory: string; manifest: CheckpointManifest }> {
  const { scope, guardRunId, label, io = makeEffectiveLedgerIo() } = options;
  const { runDirectory } = await assertPrivateBaselineDirectoryChain({
    scope,
    sourceId: guardRunId,
    io,
  });
  const manifest = await readCheckpointManifest(runDirectory);
  if (manifest.cwd !== scope.cwd) {
    throw new Error(`The snapshot of the ${label} belongs to another folder.`);
  }
  return { runDirectory, manifest };
}

/** Indexes the files that a snapshot stores by path. */
export function createSnapshotEntriesByPath(
  manifest: Readonly<CheckpointManifest>,
): Map<string, ManifestPresentEntry> {
  return new Map(
    manifest.entries.flatMap((entry) => {
      return entry.status === "present" ? [[entry.path, entry] as const] : [];
    }),
  );
}
