import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { TreeFile } from "../records/delivery.types.ts";
import { openSnapshot } from "./snapshotHelpers.ts";

/**
 * Reads which files a step started from, as its own snapshot lists them.
 *
 * A step without checks has no ledger, so this is all that its child recorded.
 */
export async function readStepSnapshotFiles(
  options: Readonly<{ scope: WorkspaceScope; guardRunId: string }>,
): Promise<TreeFile[]> {
  const { manifest } = await openSnapshot({ ...options, label: "step" });
  return manifest.entries.flatMap((entry) => {
    if (entry.status === "absent") {
      return [];
    }
    const { path, mode, size, sha256 } = entry;
    return [{ path, mode, size, sha256 }];
  });
}
