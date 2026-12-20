import { randomBytes } from "node:crypto";
import { mkdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonicalizeJson } from "../baseline/baseline.ts";
import { pathsOverlap } from "../shared/fsNoFollow.ts";
import { RUN_ID_SCHEMA } from "./baseSchemas.ts";
import { parseStrictSafe } from "./leakScan.ts";
import {
  ensurePrivateOutDir,
  readOptionalRegularFile,
  writeAtomicPrivateFile,
} from "./atomicIo.ts";
import { assertSafeEvidencePath, getValidatedOut } from "./safePaths.ts";

const SCRATCH_MARKER_NAME = ".magpie-owned-scratch" as const;

const SCRATCH_MARKER_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  token: z.string().regex(/^[0-9a-f]{32}$/),
});

/** Options for allocating an owned disposable native scratch directory. */
export type CreateOwnedScratchOptions = {
  parentDir: string;
  runId: string;
  out: string;
  inputs?: string;
};

/** Options for safely deleting an owned disposable native scratch dir. */
export type CleanupOwnedScratchOptions = {
  scratchDir: string;
  runId: string;
  out: string;
  inputs?: string;
};

/** Rejects `candidate` when it overlaps retained evidence or inputs dirs. */
async function _assertNoScratchOverlap(
  candidate: string,
  out: string,
  inputs: string | undefined,
  action: string,
): Promise<void> {
  const { canonicalOut, canonicalInputs } = await getValidatedOut(out, inputs);
  if (pathsOverlap(candidate, canonicalOut)) {
    throw new Error(`${action} must not overlap evidence destination.`);
  }
  if (
    canonicalInputs !== undefined &&
    pathsOverlap(candidate, canonicalInputs)
  ) {
    throw new Error(`${action} must not overlap inputs directory.`);
  }
}

/**
 * Allocates a private (`0700`) owned native scratch directory separate from
 * retained evidence, stamped with `.magpie-owned-scratch` for safe cleanup.
 *
 * @param options Scratch parent dir, run ID, and retained evidence paths.
 * @returns Canonical path to the newly created scratch directory.
 */
export async function createOwnedScratch(
  options: Readonly<CreateOwnedScratchOptions>,
): Promise<string> {
  const runId = parseStrictSafe(RUN_ID_SCHEMA, options.runId, "runId");
  const parent = await assertSafeEvidencePath(
    options.parentDir,
    "scratch parent directory",
  );
  await _assertNoScratchOverlap(
    parent.canonical,
    options.out,
    options.inputs,
    "Scratch parent",
  );
  await ensurePrivateOutDir(parent.canonical, parent.exists);
  const scratchDir = join(
    parent.canonical,
    `magpie-scratch-${runId}-${randomBytes(8).toString("hex")}`,
  );
  await mkdir(scratchDir, { recursive: false, mode: 0o700 });
  const marker = {
    schemaVersion: 1 as const,
    runId,
    token: randomBytes(16).toString("hex"),
  };
  try {
    await writeAtomicPrivateFile(
      scratchDir,
      SCRATCH_MARKER_NAME,
      Buffer.from(`${canonicalizeJson(marker)}\n`, "utf8"),
    );
  } catch (error: unknown) {
    await rmdir(scratchDir).catch(() => {});
    throw error;
  }
  return scratchDir;
}

/** Reads and validates `.magpie-owned-scratch` against `runId`. */
async function _assertScratchOwnership(
  canonicalScratch: string,
  runId: string,
): Promise<void> {
  const markerBuf = await readOptionalRegularFile(
    join(canonicalScratch, SCRATCH_MARKER_NAME),
    "scratch ownership marker",
  );
  if (markerBuf === undefined) {
    throw new Error("Refusing to remove unowned scratch directory.");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(markerBuf.toString("utf8"));
  } catch {
    throw new Error("Scratch ownership marker is invalid JSON.");
  }
  const marker = parseStrictSafe(
    SCRATCH_MARKER_SCHEMA,
    parsedJson,
    "scratch marker",
  );
  if (marker.runId !== runId) {
    throw new Error("Scratch ownership marker does not match runId.");
  }
}

/**
 * Safely deletes an owned scratch directory after verifying it is not a
 * symlink, destructive target, Git repo, or evidence/inputs overlap, and that
 * its `.magpie-owned-scratch` marker matches `runId`.
 *
 * @param options Scratch path, run ID, and retained evidence/input paths.
 */
export async function cleanupOwnedScratch(
  options: Readonly<CleanupOwnedScratchOptions>,
): Promise<void> {
  const runId = parseStrictSafe(RUN_ID_SCHEMA, options.runId, "runId");
  const scratch = await assertSafeEvidencePath(
    options.scratchDir,
    "scratch directory",
  );
  if (!scratch.exists) {
    return;
  }
  await _assertNoScratchOverlap(
    scratch.canonical,
    options.out,
    options.inputs,
    "Refusing to clean up path that",
  );
  await _assertScratchOwnership(scratch.canonical, runId);
  await rm(scratch.canonical, { recursive: true, force: false });
}
