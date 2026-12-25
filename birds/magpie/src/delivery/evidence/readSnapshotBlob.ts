import { join } from "node:path";
import type { ManifestPresentEntry } from "../../guards/checkpoint/checkpoint.types.ts";
import { assertPrivateRealDirectory } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  readBoundedPrivateFile,
  type EffectiveLedgerIo,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";

/** Reads one stored file of a snapshot and checks it against the manifest. */
export async function readSnapshotBlob(
  options: Readonly<{
    snapshotDirectory: string;
    entry: Readonly<ManifestPresentEntry>;
    io: EffectiveLedgerIo;
  }>,
): Promise<Buffer> {
  const { snapshotDirectory, entry, io } = options;
  const { id, size, sha256 } = entry;
  const filesDirectory = join(snapshotDirectory, "files");
  await assertPrivateRealDirectory({
    directoryPath: filesDirectory,
    label: "files directory of the snapshot",
    io,
  });
  const stored = await readBoundedPrivateFile({
    filePath: join(filesDirectory, id),
    label: "stored file",
    maxBytes: size,
    io,
  });
  if (stored.rawBytes.byteLength !== size || stored.sha256 !== sha256) {
    throw new Error("the stored file is damaged.");
  }
  return stored.rawBytes;
}
