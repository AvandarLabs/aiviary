import { scanPlanTree } from "../workspace/workspaceHelpers.ts";
import type { Baseline, LoadBaselineOptions } from "./baseline.types.ts";
import {
  assertPrivateArtifactsStillIntact,
  readVerifiedBaselineFiles,
  verifyBaselineSpills,
} from "./baselineFileHelpers.ts";
import {
  createBaselineFromVerifiedHistory,
  prepareBaselineInputs,
  validateBaselineRecords,
} from "./baselineValidationHelpers.ts";

export type {
  Baseline,
  BaselineArtifacts,
  BaselinePin,
  BaselineRow,
  LoadBaselineOptions,
  PinnedBaselineFile,
} from "./baseline.types.ts";

/**
 * Reads and validates an explicit historical evidence-ledger baseline
 * (`guards/run-<id>`) against the live workspace without executing checks,
 * calling `isFresh`, reconstructing a writer, or searching for a latest run.
 *
 * Returns `undefined` when `sourceId` is omitted, or returns only source
 * identity, artifact pins, attempt-zero tree digest, timestamps, check IDs,
 * and ordinary exit codes.
 */
export async function loadBaseline(
  options: Readonly<LoadBaselineOptions>,
): Promise<Baseline | undefined> {
  if (options.sourceId === undefined) {
    if (options.expected !== undefined) {
      throw new Error("Pinned baseline requires an explicit sourceId.");
    }
    return undefined;
  }
  const prepared = prepareBaselineInputs(options);
  const files = await readVerifiedBaselineFiles(prepared);
  const summary = validateBaselineRecords({ prepared, files });
  await verifyBaselineSpills({
    prepared,
    directories: files.directories,
    results: summary.results,
  });
  const currentTree = await scanPlanTree({
    scope: prepared.scope,
    runId: prepared.sourceId,
    declarationDigest: prepared.selection.declarationDigest,
    retainedPaths: files.manifestData.manifestPaths,
    gitEnv: prepared.gitEnv,
  });
  if (currentTree.digest !== summary.baselineDigest) {
    throw new Error(
      "Current workspace tree does not match historical baseline attempt 0.",
    );
  }
  await assertPrivateArtifactsStillIntact({
    scope: prepared.scope,
    sourceId: prepared.sourceId,
    directories: files.directories,
    manifestData: files.manifestData,
    ledgerData: files.ledgerData,
    io: prepared.io,
  });
  return createBaselineFromVerifiedHistory({
    sourceId: prepared.sourceId,
    files,
    summary,
  });
}
