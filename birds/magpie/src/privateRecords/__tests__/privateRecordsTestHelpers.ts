import { join } from "node:path";
import { generateStorageHexId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { createPlanHarness } from "../../planning/store/__tests__/storeTestHelpers.ts";
import type { RecordIo, RecordRef } from "../privateRecords.types.ts";
import { withRecordLock } from "../recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../recordPrimitivesHelpers.ts";
import { replaceRecordFile } from "../recordPublishHelpers.ts";

/** Advice that every test build reference carries. */
export const BUILD_REMEDY = "Start a new build with --magpie-build <plan-id>.";

/** Points a fresh `builds` reference at a disposable validated scope. */
export async function createBuildFixture(id = generateStorageHexId()): Promise<{
  root: string;
  buildsDirectory: string;
  buildDirectory: string;
  ref: RecordRef;
}> {
  const harness = await createPlanHarness();
  const buildsDirectory = join(harness.home, "builds");
  return {
    root: harness.root,
    buildsDirectory,
    buildDirectory: join(buildsDirectory, id),
    ref: {
      scope: harness.scope,
      collection: "builds",
      id,
      remedy: BUILD_REMEDY,
    },
  };
}

/** Replaces `build.json` under the lock and returns its published pin. */
export function replaceBuildFile(
  options: Readonly<{ ref: RecordRef; json: string; recordIo?: RecordIo }>,
): ReturnType<typeof replaceRecordFile> {
  const { ref, json } = options;
  const effectiveIo = createEffectiveRecordIo(options.recordIo);
  return withRecordLock({
    ref,
    io: effectiveIo,
    run: (lock) => {
      return replaceRecordFile({
        ref,
        lock,
        fileName: "build.json",
        payload: Buffer.from(json),
        io: effectiveIo,
      });
    },
  });
}
