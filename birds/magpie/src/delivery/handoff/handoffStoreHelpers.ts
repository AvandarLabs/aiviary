import { createHash } from "node:crypto";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { decodeStrictJsonObject } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import { withRecordLock } from "../../privateRecords/recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../../privateRecords/recordPrimitivesHelpers.ts";
import { replaceRecordFile } from "../../privateRecords/recordPublishHelpers.ts";
import { readRecordFile } from "../../privateRecords/recordReadHelpers.ts";
import {
  MAX_BUILD_BYTES,
  createBuildRef,
} from "../store/storeHelpers/storeHelpers.ts";
import type { Handoff, SavedHandoff } from "./handoff.types.ts";
import { HANDOFF_SCHEMA } from "./handoffSchemas.ts";

const _HANDOFF_FILE_NAME = "handoff.json";

/** Encodes a pull request as the bytes that its digest covers. */
function _encodeHandoff(handoff: Readonly<Handoff>): Buffer {
  return Buffer.from(`${JSON.stringify(handoff)}\n`, "utf8");
}

/** Hashes the bytes of `handoff.json`. */
function _hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Computes the digest that a pull request would have if it was saved. */
export function buildSha256FromHandoff(handoff: Readonly<Handoff>): string {
  return _hashBytes(_encodeHandoff(handoff));
}

/** Reads the saved pull request of a build and hashes its exact bytes. */
export async function readHandoff(
  options: Readonly<{ scope: WorkspaceScope; buildId: string }>,
): Promise<SavedHandoff> {
  const { buildId } = options;
  const { bytes } = await readRecordFile({
    ref: createBuildRef(options),
    fileName: _HANDOFF_FILE_NAME,
    maxBytes: MAX_BUILD_BYTES,
    io: createEffectiveRecordIo(),
  });
  const parsed = HANDOFF_SCHEMA.safeParse(
    decodeStrictJsonObject({
      rawBytes: bytes,
      label: `pull request of build ${buildId}`,
      maxBytes: MAX_BUILD_BYTES,
    }),
  );
  if (!parsed.success || parsed.data.buildId !== buildId) {
    throw new Error(
      `The saved pull request of build ${buildId} is not valid.`,
      {
        cause: parsed.error,
      },
    );
  }
  return { handoff: parsed.data, sha256: _hashBytes(bytes) };
}

/**
 * Saves the pull request of a build, instead of an older one, and reads it
 * back.
 *
 * The digest covers what a later read will find, not what should be there.
 */
export async function writeHandoff(
  options: Readonly<{ scope: WorkspaceScope; handoff: Handoff }>,
): Promise<SavedHandoff> {
  const { scope, handoff } = options;
  const { buildId } = handoff;
  const ref = createBuildRef({ scope, buildId });
  const io = createEffectiveRecordIo();
  await withRecordLock({
    ref,
    io,
    run: (lock) => {
      return replaceRecordFile({
        ref,
        lock,
        fileName: _HANDOFF_FILE_NAME,
        payload: _encodeHandoff(handoff),
        io,
      });
    },
  });
  const savedHandoff = await readHandoff({ scope, buildId });
  if (savedHandoff.sha256 !== buildSha256FromHandoff(handoff)) {
    throw new Error(
      `The pull request of build ${buildId} was not saved intact.`,
    );
  }
  return savedHandoff;
}
