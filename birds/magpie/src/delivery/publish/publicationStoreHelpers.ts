import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { decodeStrictJsonObject } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import { withRecordLock } from "../../privateRecords/recordLockHelpers.ts";
import {
  buildRecordFilePath,
  createEffectiveRecordIo,
} from "../../privateRecords/recordPrimitivesHelpers.ts";
import { replaceRecordFile } from "../../privateRecords/recordPublishHelpers.ts";
import { readRecordFile } from "../../privateRecords/recordReadHelpers.ts";
import { createBuildRef } from "../store/storeHelpers/storeHelpers.ts";
import type { Publication } from "./publish.types.ts";
import { PUBLICATION_SCHEMA } from "./publicationSchemas/publicationSchemas.ts";

const _PUBLICATION_FILE_NAME = "publication.json";
const _MAX_PUBLICATION_BYTES = 64 * 1024;

/** Files that hand long or unusual text to Git and `gh`. */
export type PublishFileName =
  | "commit-message.txt"
  | "commit-paths.txt"
  | "new-paths.txt"
  | "pull-request.md";

type BuildFileOptions = { scope: WorkspaceScope; buildId: string };

/** Replaces one private file of the build and returns its path. */
async function _replaceFile(
  options: Readonly<BuildFileOptions & { fileName: string; payload: Buffer }>,
): Promise<string> {
  const { fileName, payload } = options;
  const ref = createBuildRef(options);
  const io = createEffectiveRecordIo();
  return withRecordLock({
    ref,
    io,
    run: async (lock) => {
      await replaceRecordFile({ ref, lock, fileName, payload, io });
      return buildRecordFilePath({
        collection: ref.collection,
        recordDirectory: lock.directories.recordDirectory,
        fileName,
      });
    },
  });
}

/** Reads how far the build was published, or nothing if it never started. */
export async function readPublication(
  options: Readonly<BuildFileOptions>,
): Promise<Publication | undefined> {
  const { buildId } = options;
  const recordFile = await readRecordFile({
    ref: createBuildRef(options),
    fileName: _PUBLICATION_FILE_NAME,
    maxBytes: _MAX_PUBLICATION_BYTES,
    io: createEffectiveRecordIo(),
  }).catch((error: unknown) => {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (recordFile === undefined) {
    return undefined;
  }
  const parsed = PUBLICATION_SCHEMA.safeParse(
    decodeStrictJsonObject({
      rawBytes: recordFile.bytes,
      label: `publication of build ${buildId}`,
      maxBytes: _MAX_PUBLICATION_BYTES,
    }),
  );
  if (!parsed.success) {
    throw new Error(`The publication of build ${buildId} is not valid.`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Saves how far the build was published. */
export async function writePublication(
  options: Readonly<BuildFileOptions & { publication: Publication }>,
): Promise<Publication> {
  const publication = PUBLICATION_SCHEMA.parse(options.publication);
  await _replaceFile({
    ...options,
    fileName: _PUBLICATION_FILE_NAME,
    payload: Buffer.from(`${JSON.stringify(publication)}\n`, "utf8"),
  });
  return publication;
}

/** Saves a private file for Git or `gh` to read, and returns its path. */
export async function writePublishFile(
  options: Readonly<
    BuildFileOptions & { fileName: PublishFileName; text: string }
  >,
): Promise<string> {
  return _replaceFile({
    ...options,
    payload: Buffer.from(options.text, "utf8"),
  });
}
