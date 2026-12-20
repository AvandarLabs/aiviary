import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Arm } from "../barePi/barePi.ts";
import {
  assertSafeEvidencePath,
  cleanupOwnedScratch,
  formatSafeZodError,
  parseJsonStrictSafe,
  saveEvidence,
} from "../evidence/evidence.ts";
import type { Attempt, Campaign, Resource } from "../evidence/schemas.ts";
import { isCompleteMeasuredRow } from "../report/bootstrap.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  getErrorCode,
  makeSiblingRuntimeDirFromOut,
  writeAtomicPrivateFile,
} from "../shared/fsNoFollow.ts";
import {
  getExpectedArmConfigsFromManifest,
  getKnownTaskMetadataFromInputs,
  readCanonicalRegularFile,
} from "./campaignHashes.ts";
import {
  buildFaultAttemptFromReservation,
  extractSafeAttemptFaults,
} from "./faultBuilders.ts";
import {
  PAIR_MARKERS_SCHEMA,
  type OwnershipRecord,
  type PairMarkersFile,
  type SlotReservation,
} from "./recoverySchemas.ts";

/** Ensures a private `0700` dir exists safely outside Git with no symlinks. */
async function _ensurePrivateDir(
  dirPath: string,
  label: string,
): Promise<string> {
  const checked = await assertSafeEvidencePath(dirPath, label);
  if (!checked.exists) {
    await mkdir(checked.canonical, { recursive: true, mode: 0o700 });
  }
  const stats = await lstat(checked.canonical);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular directory.`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error(`${label} must have mode 0700.`);
  }
  return checked.canonical;
}

/**
 * Atomically writes `pair-markers.json` (`0600`, exclusive temp + fsync +
 * rename) inside `runtimeDir`.
 *
 * @param runtimeDir Private sibling runtime directory.
 * @param markers Validated pair markers payload.
 */
export async function writePairMarkersAtomic(
  runtimeDir: string,
  markers: Readonly<PairMarkersFile>,
): Promise<void> {
  const checked = PAIR_MARKERS_SCHEMA.safeParse(markers);
  if (!checked.success) {
    throw new Error(formatSafeZodError("pair-markers.json", checked.error));
  }
  const canonicalRuntime = await _ensurePrivateDir(
    runtimeDir,
    "campaign runtime directory",
  );
  const targetPath = join(canonicalRuntime, "pair-markers.json");
  const existing = await lstat(targetPath).catch((error: unknown) => {
    return getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  ) {
    throw new Error("Refusing to overwrite non-regular pair-markers.json.");
  }
  const bytes = Buffer.from(
    `${JSON.stringify(checked.data, undefined, 2)}\n`,
    "utf8",
  );
  await writeAtomicPrivateFile(targetPath, bytes);
}

/** Reads optional `pair-markers.json` from `runtimeDir`, validating runId. */
export async function readOptionalPairMarkers(
  runtimeDir: string,
  runId: string,
): Promise<PairMarkersFile | undefined> {
  const markerPath = join(runtimeDir, "pair-markers.json");
  let bytes: Buffer;
  try {
    bytes = await readCanonicalRegularFile(markerPath, "pair-markers.json");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed = parseJsonStrictSafe(
    bytes.toString("utf8"),
    PAIR_MARKERS_SCHEMA,
    "pair-markers.json",
  );
  if (parsed.runId !== runId) {
    throw new Error("pair-markers.json runId does not match campaign.json.");
  }
  return parsed;
}

/**
 * Validates and cleans up owned leftover scratch directories under
 * `<runtimeDir>/scratch`, refusing symlinks or unowned directories and never
 * removing retained evidence in `out`.
 *
 * @param options Sibling runtime directory, campaign `runId`, and `out`.
 */
export async function cleanupOwnedScratchTree(
  options: Readonly<{
    runtimeDir: string;
    runId: string;
    out: string;
  }>,
): Promise<void> {
  const scratchRoot = join(options.runtimeDir, "scratch");
  let stats;
  try {
    stats = await lstat(scratchRoot);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Scratch root must be a regular non-symlink directory.");
  }
  const entries = await readdir(scratchRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(
        `Refusing unowned non-directory scratch entry ${entry.name}.`,
      );
    }
    await cleanupOwnedScratch({
      scratchDir: join(scratchRoot, entry.name),
      runId: options.runId,
      out: options.out,
    });
  }
}

/** Finds an existing row matching a reservation ordinal and identity. */
function _findMatchingAttemptForReservation(
  attempts: readonly Attempt[],
  reservation: Readonly<SlotReservation>,
): Attempt | undefined {
  const byOrder = attempts.find((row) => {
    return row.actualOrder === reservation.actualOrder;
  });
  if (byOrder === undefined) {
    return undefined;
  }
  if (
    byOrder.slot.pairId !== reservation.pairId ||
    byOrder.slot.arm !== reservation.arm ||
    byOrder.attemptGroup !== reservation.attemptGroup
  ) {
    throw new Error(
      `Reservation at actualOrder ${reservation.actualOrder} conflicts with persisted attempt row.`,
    );
  }
  return byOrder;
}

/** Updates one reservation entry from a matched persisted attempt row. */
function _reservationStatusFromMatchedRow(
  reservation: Readonly<SlotReservation>,
  matched: Readonly<Attempt>,
): SlotReservation {
  const complete = isCompleteMeasuredRow(matched);
  return {
    ...reservation,
    status: complete ? "settled" : "faulted",
    ...(complete ? {} : { faultCode: extractSafeAttemptFaults(matched)[0] }),
  };
}

type SettleOneReservationOptions = {
  reservation: Readonly<SlotReservation>;
  canonicalOut: string;
  runtimeDir: string;
  repoRoot: string;
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: Attempt[];
  slotByKey: ReadonlyMap<string, Slot>;
  armConfigs: Readonly<Partial<Record<Arm, string>>>;
};

/** Settles one durable reservation entry during recovery. */
async function _settleOneRecoveredReservation(
  options: Readonly<SettleOneReservationOptions>,
): Promise<SlotReservation> {
  const { reservation, slotByKey, armConfigs, attempts } = options;
  const slot = slotByKey.get(`${reservation.pairId}::${reservation.arm}`);
  if (
    slot === undefined ||
    armConfigs[reservation.arm] !== reservation.configId
  ) {
    throw new Error(
      `Persisted slot reservation pin mismatch for ${reservation.pairId}.`,
    );
  }
  const matched = _findMatchingAttemptForReservation(attempts, reservation);
  if (reservation.status !== "reserved") {
    return { ...reservation };
  }
  if (matched !== undefined) {
    return _reservationStatusFromMatchedRow(reservation, matched);
  }
  const taskMetadata = await getKnownTaskMetadataFromInputs({
    slot,
    repoRoot: options.repoRoot,
    stagedCacheDir: join(options.runtimeDir, "staged"),
  });
  const faultRow = buildFaultAttemptFromReservation({
    campaignId: options.campaign.runId,
    slot,
    reservation,
    resources: options.resources,
    faultCode: "interrupted",
    taskMetadata,
    lastObservedPhase: "unknown",
  });
  await saveEvidence({
    out: options.canonicalOut,
    kind: "attempt",
    value: faultRow,
  });
  attempts.push(faultRow);
  return { ...reservation, status: "faulted", faultCode: "interrupted" };
}

/** Options for settling unfinished pre-dispatch reservations on recovery. */
export type SettleUnfinishedReservationsOptions = {
  canonicalOut: string;
  runtimeDir: string;
  repoRoot: string;
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: readonly Attempt[];
  expectedSlots: readonly Slot[];
  existingMarkers?: Readonly<PairMarkersFile>;
};

/** Retains and settles any unfinished pre-dispatch reservations on recovery. */
export async function settleUnfinishedReservations(
  options: Readonly<SettleUnfinishedReservationsOptions>,
): Promise<{ attempts: Attempt[]; slotReservations: SlotReservation[] }> {
  const rawReservations = options.existingMarkers?.slotReservations ?? [];
  const attempts = [...options.attempts];
  if (rawReservations.length === 0) {
    return { attempts, slotReservations: [] };
  }
  const armConfigs = getExpectedArmConfigsFromManifest(options.resources);
  const slotByKey = new Map<string, Slot>(
    options.expectedSlots.map((slot) => {
      return [`${slot.pairId}::${slot.arm}`, slot] as const;
    }),
  );
  const settledReservations: SlotReservation[] = [];
  for (const reservation of rawReservations) {
    const updated = await _settleOneRecoveredReservation({
      reservation,
      canonicalOut: options.canonicalOut,
      runtimeDir: options.runtimeDir,
      repoRoot: options.repoRoot,
      campaign: options.campaign,
      resources: options.resources,
      attempts,
      slotByKey,
      armConfigs,
    });
    settledReservations.push(updated);
  }
  return { attempts, slotReservations: settledReservations };
}

/** Fails closed when an unconfirmed teardown record remains. */
function _assertNoUncertainTeardownOwnership(
  existingMarkers: Readonly<PairMarkersFile> | undefined,
): void {
  const uncertain = (existingMarkers?.ownershipRecords ?? []).find((record) => {
    return record.teardownUncertain;
  });
  if (uncertain !== undefined) {
    const resourceLabel = uncertain.composeProject ?? uncertain.id;
    throw new Error(
      `Unconfirmed teardown [${uncertain.faultCode ?? "stop_unconfirmed"}] retained for ${uncertain.kind} (${resourceLabel}) on ${uncertain.pairId}; confirm container/process shutdown before resuming.`,
    );
  }
}

/** Drops scratch ownership records only after confirming removal on disk. */
async function _reconcileScratchOwnershipRecords(
  runtimeDir: string,
  records: readonly OwnershipRecord[],
): Promise<OwnershipRecord[]> {
  const remaining = await Promise.all(
    records.map(async (record) => {
      if (record.kind !== "scratch_dir" || record.scratchName === undefined) {
        return record;
      }
      const target = join(runtimeDir, "scratch", record.scratchName);
      const exists = await lstat(target)
        .then(() => {
          return true;
        })
        .catch((error: unknown) => {
          return getErrorCode(error) === "ENOENT"
            ? false
            : Promise.reject(error);
        });
      return exists ? record : undefined;
    }),
  );
  return remaining.filter((entry): entry is OwnershipRecord => {
    return entry !== undefined;
  });
}

/** Checks runtime ownership state and cleans confirmed owned scratch dirs. */
export async function recoverRuntimeOwnership(options: {
  canonicalOut: string;
  runId: string;
}): Promise<{
  runtimeDir: string;
  existingMarkers?: PairMarkersFile;
  ownershipRecords: OwnershipRecord[];
}> {
  const runtimeDir = makeSiblingRuntimeDirFromOut(options.canonicalOut);
  const existingMarkers = await readOptionalPairMarkers(
    runtimeDir,
    options.runId,
  );
  _assertNoUncertainTeardownOwnership(existingMarkers);
  await cleanupOwnedScratchTree({
    runtimeDir,
    runId: options.runId,
    out: options.canonicalOut,
  });
  const ownershipRecords = await _reconcileScratchOwnershipRecords(
    runtimeDir,
    existingMarkers?.ownershipRecords ?? [],
  );
  return { runtimeDir, existingMarkers, ownershipRecords };
}
