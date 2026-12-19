import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import {
  loadCalibrationManifest,
  loadStoredCalibrationManifestForBaseline,
  verifyPersistedCalibration,
} from "../calibration/calibration.ts";
import type { CalibrationManifest } from "../calibration/calibration.ts";
import {
  assertSafeEvidencePath,
  cleanupOwnedScratch,
  formatSafeZodError,
  parseJsonStrictSafe,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  OBSERVED_EXECUTION_PHASE_SCHEMA,
  REASON_CODE_SCHEMA,
  RUN_ID_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Campaign,
  ObservedExecutionPhase,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import { hashDirectoryTree, loadFixture } from "../fixtures/fixtures.ts";
import type { InnerFixtureId } from "../fixtures/fixtures.ts";
import {
  isCompleteMeasuredRow,
  normalizePairRows,
  validateAttemptChronology,
} from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import {
  ARM_SCHEMA,
  buildSchedule,
  loadScheduleManifest,
  SLOT_SCHEMA,
} from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { DEFAULT_MACHINE_LOCK_PATH } from "../supervisor/supervisor.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_LOCK_PATH = DEFAULT_MACHINE_LOCK_PATH;

/** Pair ID of the mandatory L3 inner smoke pair. */
export const SMOKE_INNER_PAIR_ID = "inner-r1-01-inclusive-date-filter" as const;

/** Pair ID of the mandatory L3 outer smoke pair. */
export const SMOKE_OUTER_PAIR_ID =
  "outer-r1-01-constraints-scheduling" as const;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const SHA256_SCHEMA = z.string().regex(/^[0-9a-f]{64}$/);
const DIGEST_SCHEMA = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const SAFE_RESOURCE_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UTC_ISO_SCHEMA = z
  .string()
  .regex(
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/,
  );

const LOCK_PAYLOAD_SCHEMA = z.strictObject({
  pid: z.number().int().positive(),
  runId: RUN_ID_SCHEMA,
  token: z.string().regex(/^[0-9a-f]{32}$/),
  acquiredAtUtc: z.string().min(1),
});

const SLOT_RESERVATION_SCHEMA = z.strictObject({
  pairId: SLOT_SCHEMA.shape.pairId,
  arm: ARM_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  actualOrder: z.number().int().min(1).max(1000),
  configId: SHA256_SCHEMA,
  reservedAtUtc: UTC_ISO_SCHEMA,
  status: z.enum(["reserved", "settled", "faulted"]),
  faultCode: REASON_CODE_SCHEMA.optional(),
  fixtureOrInstructionHash: DIGEST_SCHEMA.optional(),
  verifierHash: DIGEST_SCHEMA.optional(),
  taskBytes: z.number().int().min(1).max(1_048_576).optional(),
  lastObservedPhase: OBSERVED_EXECUTION_PHASE_SCHEMA.optional(),
  observedWarmState: z.enum(["warm", "reloaded"]).optional(),
  observedReloaded: z.boolean().optional(),
});

const OWNERSHIP_RECORD_SCHEMA = z.strictObject({
  id: z.string().regex(SAFE_RESOURCE_TOKEN_RE),
  kind: z.enum(["scratch_dir", "compose_stack", "native_process"]),
  pairId: SLOT_SCHEMA.shape.pairId,
  arm: ARM_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  actualOrder: z.number().int().min(1).max(1000),
  status: z.enum(["active", "cleanup_failed"]),
  faultCode: REASON_CODE_SCHEMA.optional(),
  scratchName: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  composeProject: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  containerId: z.string().regex(SAFE_RESOURCE_TOKEN_RE).optional(),
  teardownUncertain: z.boolean(),
});

const PAIR_MARKERS_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  completedPairs: z.record(
    z.string().min(1),
    z.strictObject({
      attemptGroup: z.number().int().min(1).max(1000),
      pairSha256: SHA256_SCHEMA,
    }),
  ),
  invalidGroups: z.record(
    z.string().min(1),
    z.array(z.number().int().min(1).max(1000)).max(256),
  ),
  slotReservations: z.array(SLOT_RESERVATION_SCHEMA).max(1000).optional(),
  ownershipRecords: z.array(OWNERSHIP_RECORD_SCHEMA).max(256).optional(),
});

/** Per-campaign source SHA-256 hashes (separate from immutable arm hashes). */
export type CampaignSourceHashes = NonNullable<Campaign["sourceHashes"]>;

/** Durable pre-dispatch slot reservation entry stored in `pair-markers.json`. */
export type SlotReservation = z.infer<typeof SLOT_RESERVATION_SCHEMA>;

/** Durable scratch/container ownership record retained until cleanup confirms. */
export type OwnershipRecord = z.infer<typeof OWNERSHIP_RECORD_SCHEMA>;

/** Durable atomic pair completion and invalid-group marker file format. */
export type PairMarkersFile = z.infer<typeof PAIR_MARKERS_SCHEMA>;

/** Known immutable task metadata preserved on generic dispatch fault rows. */
export type KnownTaskMetadata = {
  fixtureOrInstructionHash: string;
  verifierHash: string;
  taskBytes: number;
};

/** Observed model residency state captured before slot dispatch. */
export type ObservedResidencyInfo = {
  warmState: "warm" | "reloaded";
  reloaded: boolean;
};

/** Options for constructing a sanitized typed-fault `Attempt` from a reservation. */
export type BuildFaultAttemptOptions = {
  campaignId: string;
  slot: Readonly<Slot>;
  reservation: Readonly<SlotReservation>;
  resources: readonly Resource[];
  faultCode: ReasonCode;
  taskMetadata?: Readonly<KnownTaskMetadata>;
  lastObservedPhase?: ObservedExecutionPhase;
  observedResidency?: Readonly<ObservedResidencyInfo>;
};

/** Options accepted by `recoverCampaign` and `inspectAndRecoverCampaign`. */
export type RecoverCampaignOptions = {
  repoRoot?: string;
  lockPath?: string;
  activeLock?: Readonly<MachineLockHandle>;
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
};

/** Full validated state returned by `inspectAndRecoverCampaign`. */
export type RecoverySnapshot = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  completedPairGroups: Map<string, number>;
  invalidGroupsByPair: Map<string, number[]>;
  slotReservations: SlotReservation[];
  ownershipRecords: OwnershipRecord[];
  summary: Summary;
  runtimeDir: string;
  canonicalOut: string;
};

const SOURCE_HASH_GROUPS = {
  schedule: [
    "evals/magpie/schedule.v1.json",
    "evals/magpie/outer/tasks.v1.json",
    "scripts/magpie-eval/schedule/schedule.ts",
  ],
  calibration: [
    "evals/magpie/calibration.v1.json",
    "scripts/magpie-eval/calibration/calibration.ts",
    "scripts/magpie-eval/calibration/l2Controls.ts",
  ],
  reducer: [
    "scripts/magpie-eval/report/report.ts",
    "scripts/magpie-eval/report/bootstrap.ts",
  ],
  evidenceSchemas: [
    "evals/magpie/evidence.v1.json",
    "scripts/magpie-eval/evidence/schemas.ts",
    "scripts/magpie-eval/evidence/evidence.ts",
  ],
  reproductionTemplates: [
    "evals/magpie/runtime/compose.yaml",
    "evals/magpie/runtime/prepare.sh",
    "evals/magpie/runtime/stage.v1.json",
    "evals/magpie/outer/job.yaml",
    "evals/magpie/outer/compose.yaml",
    "evals/magpie/outer/replay.py",
    "evals/magpie/outer/verify_task.py",
    "evals/magpie/inner/eval.yaml",
    "evals/magpie/inner/configs/bare-pi.yaml",
    "evals/magpie/inner/configs/magpie-legacy.yaml",
    "evals/magpie/inner/graders/default.yaml",
    "evals/magpie/inner/graders/check.mjs",
    "evals/magpie/inner/runners/bare-pi.mjs",
    "evals/magpie/inner/runners/magpie-legacy.mjs",
  ],
  adapter: ["evals/magpie/outer/magpie_harbor.py"],
} as const;

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Reads an existing non-symlink regular file without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Resolves the private sibling runtime directory associated with a canonical
 * campaign archive path (strictly outside `canonicalOut`).
 *
 * @param canonicalOut Canonical path to the campaign evidence archive.
 * @returns Path to the private sibling runtime/cache directory.
 */
export function resolveSiblingRuntimeDir(canonicalOut: string): string {
  return join(
    dirname(canonicalOut),
    `.${basename(canonicalOut)}.magpie-runtime`,
  );
}

/** Hashes repo-relative regular files into one combined SHA-256 digest. */
async function _hashFileList(
  realRoot: string,
  relPaths: readonly string[],
): Promise<string> {
  const entries = await Promise.all(
    relPaths.map(async (relPath) => {
      const full = join(realRoot, ...relPath.split("/"));
      const bytes = await _readRegularNoFollow(full, relPath);
      return [relPath, sha256Hex(bytes)] as const;
    }),
  );
  return sha256Hex(canonicalizeJson(Object.fromEntries(entries)));
}

/**
 * Computes the 10 clean repository input hashes matching `stageInputs`.
 *
 * @param repoRoot Optional repository root path.
 * @returns Current `Campaign["cleanInputHashes"]`.
 */
export async function computeCampaignCleanInputHashes(
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<Campaign["cleanInputHashes"]> {
  const realRoot = await realpath(repoRoot);
  const hashOne = async (rel: string): Promise<string> => {
    const full = join(realRoot, ...rel.split("/"));
    return sha256Hex(await _readRegularNoFollow(full, rel));
  };
  const [
    bareManifest,
    legacyManifest,
    comparisonManifest,
    bareGolden,
    legacyGolden,
    fixturesManifest,
    outerTasksManifest,
    scheduleManifest,
    evidenceManifest,
    toolingTree,
  ] = await Promise.all([
    hashOne("evals/magpie/bare-pi.v1.json"),
    hashOne("birds/magpie-legacy/baseline.v1.json"),
    hashOne("evals/magpie/comparison.v1.json"),
    hashOne("evals/magpie/goldens/bare-pi.v1.json"),
    hashOne("evals/magpie/goldens/magpie-legacy.v1.json"),
    hashOne("evals/magpie/inner/fixtures.v1.json"),
    hashOne("evals/magpie/outer/tasks.v1.json"),
    hashOne("evals/magpie/schedule.v1.json"),
    hashOne("evals/magpie/evidence.v1.json"),
    hashDirectoryTree(join(realRoot, "scripts", "magpie-eval")),
  ]);
  return {
    bareManifest,
    legacyManifest,
    comparisonManifest,
    bareGolden,
    legacyGolden,
    fixturesManifest,
    outerTasksManifest,
    scheduleManifest,
    evidenceManifest,
    tooling: toolingTree.treeHash,
  };
}

/**
 * Computes per-campaign SHA-256 digests for schedule, calibration, reducer,
 * evidence schemas, reproduction templates, and adapter (separate from Task 9
 * immutable arm hashes).
 *
 * @param repoRoot Optional repository root path.
 * @returns Validated `CampaignSourceHashes`.
 */
export async function computeCampaignSourceHashes(
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<CampaignSourceHashes> {
  const realRoot = await realpath(repoRoot);
  const [
    schedule,
    calibration,
    reducer,
    evidenceSchemas,
    reproductionTemplates,
    adapter,
  ] = await Promise.all([
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.schedule),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.calibration),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.reducer),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.evidenceSchemas),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.reproductionTemplates),
    _hashFileList(realRoot, SOURCE_HASH_GROUPS.adapter),
  ]);
  return {
    schedule,
    calibration,
    reducer,
    evidenceSchemas,
    reproductionTemplates,
    adapter,
  };
}

/** Resolves verified `CalibrationManifest` using default or injected baseline check. */
async function _resolveVerifiedCalibrationManifest(
  realRoot: string,
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>,
): Promise<CalibrationManifest> {
  if (verifyRepoBaseline === undefined) {
    return loadCalibrationManifest(realRoot);
  }
  const baseline = await verifyRepoBaseline(realRoot);
  return loadStoredCalibrationManifestForBaseline(realRoot, baseline.commonId);
}

/**
 * Verifies baseline, schedule, calibration, `cleanInputHashes`, and required
 * `sourceHashes` against current repo state without silently resealing.
 *
 * @param campaign Persisted campaign manifest to verify.
 * @param repoRoot Optional repository root path.
 * @param verifyRepoBaseline Optional baseline/calibration verifier
 *   (defaults to `loadCalibrationManifest`).
 * @returns Verified `CalibrationManifest` for downstream step/hash checks.
 */
export async function assertCampaignPinsUnchanged(
  campaign: Readonly<Campaign>,
  repoRoot = DEFAULT_REPO_ROOT,
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(repoRoot);
  const [calibration, cleanHashes, sourceHashes] = await Promise.all([
    _resolveVerifiedCalibrationManifest(realRoot, verifyRepoBaseline),
    computeCampaignCleanInputHashes(realRoot),
    computeCampaignSourceHashes(realRoot),
  ]);
  const schedule = loadScheduleManifest(realRoot);
  if (calibration.commonId !== campaign.contractId) {
    throw new Error(
      "Campaign contractId pin mismatch; changed inputs require a new campaign.",
    );
  }
  if (schedule.scheduleId !== campaign.scheduleId) {
    throw new Error(
      "Campaign schedule pin drift detected; start a new campaign.",
    );
  }
  if (
    canonicalizeJson(cleanHashes) !==
    canonicalizeJson(campaign.cleanInputHashes)
  ) {
    throw new Error(
      "Campaign cleanInputHashes pin drift detected; changed measurement code or inputs require a new campaign.",
    );
  }
  if (campaign.sourceHashes === undefined) {
    throw new Error(
      "Campaign sourceHashes pin missing; missing source hashes require a new campaign.",
    );
  }
  if (
    canonicalizeJson(sourceHashes) !== canonicalizeJson(campaign.sourceHashes)
  ) {
    throw new Error(
      "Campaign sourceHashes pin drift detected; changed schedule, calibration, reducer, schema, template, or adapter requires a new campaign.",
    );
  }
  return calibration;
}

/** Reads a regular lock payload, throwing actionable stale-lock errors. */
async function _readLockPayload(
  lockPath: string,
): Promise<z.infer<typeof LOCK_PAYLOAD_SCHEMA>> {
  try {
    const raw = await _readRegularNoFollow(lockPath, "machine lock");
    return LOCK_PAYLOAD_SCHEMA.parse(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new Error(
      `Corrupt or stale machine lock at ${lockPath}; verify no run is active before clearing.`,
    );
  }
}

/**
 * Verifies the machine lock file is either absent (when no lock is held) or
 * still owned by `activeLock`. Never auto-deletes stale or foreign locks.
 *
 * @param lockPath Machine lock file path.
 * @param activeLock Optional currently held lock handle to verify ownership.
 */
export async function assertMachineLockClearOrOwned(
  lockPath = DEFAULT_LOCK_PATH,
  activeLock?: Readonly<MachineLockHandle>,
): Promise<void> {
  const stats = await lstat(lockPath).catch((error: unknown) => {
    return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (stats === undefined) {
    if (activeLock !== undefined) {
      throw new Error(
        `Machine lock ownership lost: lock disappeared at ${lockPath}.`,
      );
    }
    return;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(
      `Invalid machine lock ownership: ${lockPath} is not a regular file.`,
    );
  }
  const parsed = await _readLockPayload(lockPath);
  if (activeLock === undefined) {
    throw new Error(
      `Stale or active machine lock owned by pid ${parsed.pid} (${parsed.runId}) at ${lockPath}.`,
    );
  }
  if (
    parsed.pid !== process.pid ||
    parsed.runId !== activeLock.runId ||
    parsed.token !== activeLock.token
  ) {
    throw new Error(
      `Machine lock ownership mismatch at ${lockPath}; halting immediately.`,
    );
  }
}

/**
 * Checks whether two outer attempt rows prove actual Harbor verifier execution
 * (complete grade, nonzero collected tests, numeric reward, native trial ID).
 *
 * @param rows Pair of outer attempt rows (`bare-pi` and `magpie-legacy`).
 * @returns `true` iff both rows have verified Harbor verifier execution.
 */
export function hasActualHarborVerifierExecution(
  rows: readonly Attempt[],
): boolean {
  if (rows.length !== 2) {
    return false;
  }
  const arms = new Set(
    rows.map((row) => {
      return row.slot.arm;
    }),
  );
  if (!arms.has("bare-pi") || !arms.has("magpie-legacy")) {
    return false;
  }
  return rows.every((row) => {
    return (
      row.slot.tier === "outer" &&
      row.valid &&
      row.grade.complete &&
      row.grade.reward !== null &&
      row.grade.nativeGradeOrTrialId !== null &&
      row.grade.collected.status === "observed" &&
      row.grade.collected.value > 0 &&
      row.grade.verifierStatus !== "missing" &&
      row.grade.verifierStatus !== "skipped" &&
      row.grade.verifierStatus !== "error"
    );
  });
}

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

/** Writes `bytes` to `targetPath` via exclusive temp, fsync, and rename. */
async function _writePrivateFileAtomic(
  canonicalDir: string,
  targetPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const tmpPath = join(
    canonicalDir,
    `.tmp-markers-${randomBytes(12).toString("hex")}`,
  );
  const handle = await open(tmpPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmpPath, targetPath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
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
    return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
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
  await _writePrivateFileAtomic(canonicalRuntime, targetPath, bytes);
}

/** Reads optional `pair-markers.json` from `runtimeDir`, validating runId. */
async function _readOptionalPairMarkers(
  runtimeDir: string,
  runId: string,
): Promise<PairMarkersFile | undefined> {
  const markerPath = join(runtimeDir, "pair-markers.json");
  let bytes: Buffer;
  try {
    bytes = await _readRegularNoFollow(markerPath, "pair-markers.json");
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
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
    if (_errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Scratch root must be a regular non-symlink directory.");
  }
  const entries = await readdir(scratchRoot, { withFileTypes: true });
  await entries.reduce(async (previous, entry) => {
    await previous;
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
  }, Promise.resolve());
}

/** Computes a deterministic pair SHA-256 binding two validated rows. */
function _computePairSha256(rows: readonly Attempt[]): string {
  const ordered = [...rows].sort((left, right) => {
    return left.slot.arm.localeCompare(right.slot.arm);
  });
  return sha256Hex(canonicalizeJson(ordered));
}

/**
 * Extracts unambiguous expected arm `configId` pins from `resources`, throwing
 * if either arm contains conflicting calibrated `configId` entries.
 *
 * @param resources Persisted calibration resources.
 * @returns Unique expected `configId` per arm when present.
 */
export function resolveExpectedArmConfigs(
  resources: readonly Resource[],
): Partial<Record<Arm, string>> {
  const seen: Record<Arm, Set<string>> = {
    "bare-pi": new Set(),
    "magpie-legacy": new Set(),
  };
  resources.forEach((resource) => {
    const isBare =
      resource.arm === "bare-pi" &&
      (resource.calibrationLabel === "bare" ||
        resource.calibrationLabel === "arm-final");
    const isLegacy =
      resource.arm === "magpie-legacy" &&
      (resource.calibrationLabel === "addendum" ||
        resource.calibrationLabel === "arm-final");
    if (isBare || isLegacy) {
      seen[resource.arm].add(resource.configId);
    }
  });
  if (seen["bare-pi"].size > 1 || seen["magpie-legacy"].size > 1) {
    throw new Error("Conflicting calibrated arm configId pins in resources.");
  }
  return {
    "bare-pi": seen["bare-pi"].size === 1 ? [...seen["bare-pi"]][0] : undefined,
    "magpie-legacy":
      seen["magpie-legacy"].size === 1
        ? [...seen["magpie-legacy"]][0]
        : undefined,
  };
}

type AssertPersistedAttemptPinsOptions = {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  expectedSlots: readonly Slot[];
};

/** Asserts every persisted row matches campaign, schedule, and config pins. */
function _assertPersistedAttemptPins(
  options: Readonly<AssertPersistedAttemptPinsOptions>,
): void {
  const armConfigs = resolveExpectedArmConfigs(options.resources);
  if (options.attempts.length === 0) {
    return;
  }
  const slotByKey = new Map<string, Slot>(
    options.expectedSlots.map((slot) => {
      return [`${slot.pairId}::${slot.arm}`, slot] as const;
    }),
  );
  if (
    armConfigs["bare-pi"] === undefined ||
    armConfigs["magpie-legacy"] === undefined
  ) {
    throw new Error(
      "Missing required calibrated arm configId pins in resources.",
    );
  }
  options.attempts.forEach((row) => {
    if (row.campaignId !== options.campaign.runId) {
      throw new Error("Persisted attempt campaignId pin mismatch.");
    }
    const expected = slotByKey.get(`${row.slot.pairId}::${row.slot.arm}`);
    if (
      expected === undefined ||
      canonicalizeJson(row.slot) !== canonicalizeJson(expected)
    ) {
      throw new Error(
        `Persisted attempt slot/budget pin mismatch for ${row.slot.pairId}.`,
      );
    }
    const expectedConfig = armConfigs[row.slot.arm];
    if (expectedConfig === undefined || row.configId !== expectedConfig) {
      throw new Error(
        `Persisted attempt configId pin mismatch for ${row.slot.arm}.`,
      );
    }
  });
}

type RecoveredGroupMaps = {
  completedPairGroups: Map<string, number>;
  completedRowsByPair: Map<string, Attempt[]>;
  invalidGroupsByPair: Map<string, number[]>;
  nextMarkers: PairMarkersFile;
};

/** Verifies previously persisted pair markers still match `attempts.jsonl`. */
function _assertExistingMarkersIntact(
  existingMarkers: Readonly<PairMarkersFile> | undefined,
  completedMarkers: Readonly<PairMarkersFile["completedPairs"]>,
): void {
  if (existingMarkers === undefined) {
    return;
  }
  Object.entries(existingMarkers.completedPairs).forEach(([pairId, marker]) => {
    const actual = completedMarkers[pairId];
    if (
      actual === undefined ||
      actual.attemptGroup !== marker.attemptGroup ||
      actual.pairSha256 !== marker.pairSha256
    ) {
      throw new Error(
        `Pair marker mismatch for ${pairId}; retained evidence drifted.`,
      );
    }
  });
}

/** Buckets attempts by `(pairId, attemptGroup)` for deterministic recovery. */
function _groupAttemptsByPairAndGroup(
  attempts: readonly Attempt[],
): Map<string, Attempt[]> {
  const grouped = new Map<string, Attempt[]>();
  attempts.forEach((row) => {
    const key = `${row.slot.pairId}::${row.attemptGroup}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  });
  return grouped;
}

/** Appends an invalid group number for `pairId`, keeping the list sorted. */
function _recordInvalidGroup(
  invalidGroupsByPair: Map<string, number[]>,
  pairId: string,
  group: number,
): void {
  const updatedGroups = [
    ...(invalidGroupsByPair.get(pairId) ?? []),
    group,
  ].sort((left, right) => {
    return left - right;
  });
  invalidGroupsByPair.set(pairId, updatedGroups);
}

/** Resolves known immutable task bytes and evidence hashes for `slot`. */
export async function resolveKnownTaskMetadata(options: {
  slot: Readonly<Slot>;
  repoRoot?: string;
  stagedCacheDir?: string;
}): Promise<KnownTaskMetadata | undefined> {
  if (options.slot.tier === "inner") {
    try {
      const fixture = await loadFixture(
        options.slot.task as InnerFixtureId,
        options.repoRoot ?? DEFAULT_REPO_ROOT,
      );
      return {
        fixtureOrInstructionHash: `sha256:${fixture.publicTreeHash}`,
        verifierHash: `sha256:${fixture.verifierHash}`,
        taskBytes: Buffer.byteLength(fixture.prompt, "utf8"),
      };
    } catch {
      return undefined;
    }
  }
  if (options.stagedCacheDir === undefined) {
    return undefined;
  }
  const taskDir = join(options.stagedCacheDir, "tasks", options.slot.task);
  try {
    const [instructionBytes, testsTree] = await Promise.all([
      _readRegularNoFollow(join(taskDir, "instruction.md"), "instruction.md"),
      hashDirectoryTree(join(taskDir, "tests")),
    ]);
    if (instructionBytes.byteLength < 1) {
      return undefined;
    }
    return {
      fixtureOrInstructionHash: `sha256:${sha256Hex(instructionBytes)}`,
      verifierHash: `sha256:${testsTree.treeHash}`,
      taskBytes: instructionBytes.byteLength,
    };
  } catch {
    return undefined;
  }
}

/** Builds a sanitized typed-fault `Execution` block for an unsettled slot. */
function _buildUnsettledFaultExecution(
  faultCode: ReasonCode,
  lastObservedPhase: ObservedExecutionPhase,
): Attempt["execution"] {
  const reason =
    faultCode === "interrupted"
      ? ("process_killed" as const)
      : ("unobserved" as const);
  const unk = { status: "unknown" as const, reason };
  const isObservedPreLaunch =
    faultCode !== "interrupted" &&
    (lastObservedPhase === "pre_launch" ||
      lastObservedPhase === "provisioning");
  return {
    exitCode: null,
    signal: null,
    supervisorTimeout: isObservedPreLaunch ? false : unk,
    nativeTimeout: isObservedPreLaunch ? false : unk,
    terminalReason: isObservedPreLaunch ? "launch_error" : "unknown",
    lastObservedPhase,
    turns: unk,
    requestedCalls: unk,
    callStarts: unk,
    callFailures: unk,
    errors: unk,
    guardEvents: unk,
    editEvents: unk,
    compactionEvents: unk,
    requests: unk,
    firstPromptTokens: unk,
    inputTokens: unk,
    cacheReadTokens: unk,
    cacheWriteTokens: unk,
    outputTokens: unk,
    interruptedRequests: unk,
    drainedRequests: unk,
    deliveredBytes: unk,
    counterSource: "none",
    coverage: "missing",
  };
}

/** Builds a sanitized typed-fault `Grade` block for an unsettled slot. */
function _buildUnsettledFaultGrade(faultCode: ReasonCode): Attempt["grade"] {
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  return {
    nativeRunId: null,
    nativeGradeOrTrialId: null,
    collected: unk,
    passed: unk,
    failed: unk,
    verifierStatus: "missing",
    outcome: "fault",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [faultCode],
  };
}

/** Resolves observed task metadata or tagged unknown values for a fault row. */
function _resolveFaultTaskFields(options: Readonly<BuildFaultAttemptOptions>): {
  fixtureOrInstructionHash: Attempt["fixtureOrInstructionHash"];
  verifierHash: Attempt["verifierHash"];
  taskBytes: Attempt["taskBytes"];
  calibrationStepBytes: Attempt["pairedOverheadInputs"]["calibrationStepBytes"];
} {
  const { slot, reservation, resources, taskMetadata } = options;
  const targetLabel = slot.arm === "bare-pi" ? "bare" : "addendum";
  const matched = resources.find((item) => {
    return item.arm === slot.arm && item.calibrationLabel === targetLabel;
  });
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  return {
    fixtureOrInstructionHash:
      taskMetadata?.fixtureOrInstructionHash ??
      reservation.fixtureOrInstructionHash ??
      unk,
    verifierHash: taskMetadata?.verifierHash ?? reservation.verifierHash ?? unk,
    taskBytes: taskMetadata?.taskBytes ?? reservation.taskBytes ?? unk,
    calibrationStepBytes:
      matched !== undefined
        ? {
            status: "observed" as const,
            value: matched.resourceByteCounts.totalBytes,
          }
        : unk,
  };
}

/** Resolves fault residency without contradicting an observed reload. */
function _resolveFaultResidency(options: {
  faultCode: ReasonCode;
  isObservedPreLaunch: boolean;
  observedResidency?: Readonly<ObservedResidencyInfo>;
  reservation: Readonly<SlotReservation>;
}): {
  warmState: Attempt["warmState"];
  reloaded: Attempt["reloaded"];
} {
  const reason =
    options.faultCode === "interrupted"
      ? ("process_killed" as const)
      : ("unobserved" as const);
  const observedReloaded =
    options.observedResidency?.reloaded ?? options.reservation.observedReloaded;
  const observedWarmState =
    options.observedResidency?.warmState ??
    options.reservation.observedWarmState;
  if (observedReloaded === true || observedWarmState === "reloaded") {
    return { warmState: "reloaded", reloaded: true };
  }
  if (
    options.isObservedPreLaunch &&
    observedWarmState === "warm" &&
    observedReloaded === false
  ) {
    return { warmState: "warm", reloaded: false };
  }
  return {
    warmState: "unknown",
    reloaded: { status: "unknown", reason },
  };
}

/** Resolves phase and pre-launch status for an unsettled fault attempt. */
function _resolveFaultTimingContext(
  options: Readonly<BuildFaultAttemptOptions>,
): {
  elapsedReason: "process_killed" | "unobserved";
  lastObservedPhase: ObservedExecutionPhase;
  isObservedPreLaunch: boolean;
} {
  const elapsedReason =
    options.faultCode === "interrupted" ? "process_killed" : "unobserved";
  const lastObservedPhase =
    options.lastObservedPhase ??
    options.reservation.lastObservedPhase ??
    "unknown";
  const isObservedPreLaunch =
    options.faultCode !== "interrupted" &&
    (lastObservedPhase === "pre_launch" ||
      lastObservedPhase === "provisioning");
  return { elapsedReason, lastObservedPhase, isObservedPreLaunch };
}

/** Resolves timing and residency fields for an unsettled fault attempt. */
function _resolveFaultAttemptEnvelope(
  options: Readonly<BuildFaultAttemptOptions>,
): {
  warmState: Attempt["warmState"];
  reloaded: Attempt["reloaded"];
  reservedAtUtc: string;
  startedAtUtc: Attempt["startedAtUtc"];
  elapsedMs: Attempt["elapsedMs"];
  lastObservedPhase: ObservedExecutionPhase;
} {
  const timing = _resolveFaultTimingContext(options);
  const residency = _resolveFaultResidency({
    faultCode: options.faultCode,
    isObservedPreLaunch: timing.isObservedPreLaunch,
    observedResidency: options.observedResidency,
    reservation: options.reservation,
  });
  return {
    warmState: residency.warmState,
    reloaded: residency.reloaded,
    reservedAtUtc: options.reservation.reservedAtUtc,
    startedAtUtc: {
      status: "unknown",
      reason: timing.isObservedPreLaunch
        ? "not_applicable"
        : timing.elapsedReason,
    },
    elapsedMs: { status: "unknown", reason: timing.elapsedReason },
    lastObservedPhase: timing.lastObservedPhase,
  };
}

/**
 * Constructs a schema-validated sanitized fault `Attempt` row for a durably
 * reserved slot that threw or was interrupted before normal row persistence,
 * preserving known task metadata and observed residency while distinguishing
 * reservation time from worker start and marking unobserved execution facts
 * explicitly unknown rather than fabricating sentinel values.
 *
 * @param options Campaign ID, scheduled slot, durable reservation, resources, fault code.
 * @returns Validated invalidated `Attempt` preserving group and global ordinal.
 */
export function buildFaultAttemptFromReservation(
  options: Readonly<BuildFaultAttemptOptions>,
): Attempt {
  const { campaignId, slot, reservation, faultCode } = options;
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  const envelope = _resolveFaultAttemptEnvelope(options);
  const fields = _resolveFaultTaskFields(options);
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId,
    slot,
    attemptGroup: reservation.attemptGroup,
    valid: false,
    invalidationReasons: [faultCode],
    fixtureOrInstructionHash: fields.fixtureOrInstructionHash,
    verifierHash: fields.verifierHash,
    configId: reservation.configId,
    actualOrder: reservation.actualOrder,
    warmState: envelope.warmState,
    reloaded: envelope.reloaded,
    reservedAtUtc: envelope.reservedAtUtc,
    startedAtUtc: envelope.startedAtUtc,
    elapsedMs: envelope.elapsedMs,
    terminationLatencyMs: unk,
    taskBytes: fields.taskBytes,
    firstRequestFingerprints: unk,
    pairedOverheadInputs: {
      calibrationStepBytes: fields.calibrationStepBytes,
      firstPromptTokens: unk,
      taskBytes: fields.taskBytes,
    },
    execution: _buildUnsettledFaultExecution(
      faultCode,
      envelope.lastObservedPhase,
    ),
    grade: _buildUnsettledFaultGrade(faultCode),
  });
}

type SettleUnfinishedReservationsOptions = {
  canonicalOut: string;
  runtimeDir: string;
  repoRoot: string;
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: readonly Attempt[];
  expectedSlots: readonly Slot[];
  existingMarkers?: Readonly<PairMarkersFile>;
};

/** Finds an existing row matching a reservation's ordinal and verifies identity. */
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

/** Settles one durable reservation entry during recovery, persisting fault row if missing. */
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
  const taskMetadata = await resolveKnownTaskMetadata({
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

/** Retains and settles any unfinished pre-dispatch reservations on recovery. */
async function _settleUnfinishedReservations(
  options: Readonly<SettleUnfinishedReservationsOptions>,
): Promise<{ attempts: Attempt[]; slotReservations: SlotReservation[] }> {
  const rawReservations = options.existingMarkers?.slotReservations ?? [];
  const attempts = [...options.attempts];
  if (rawReservations.length === 0) {
    return { attempts, slotReservations: [] };
  }
  const armConfigs = resolveExpectedArmConfigs(options.resources);
  const slotByKey = new Map<string, Slot>(
    options.expectedSlots.map((slot) => {
      return [`${slot.pairId}::${slot.arm}`, slot] as const;
    }),
  );
  const settledReservations = await rawReservations.reduce<
    Promise<SlotReservation[]>
  >(async (previousPromise, reservation) => {
    const acc = await previousPromise;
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
    return [...acc, updated];
  }, Promise.resolve([]));
  return { attempts, slotReservations: settledReservations };
}

/** Fails closed when an unconfirmed process/container teardown record remains. */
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
          return _errorCode(error) === "ENOENT" ? false : Promise.reject(error);
        });
      return exists ? record : undefined;
    }),
  );
  return remaining.filter((entry): entry is OwnershipRecord => {
    return entry !== undefined;
  });
}

/** Assembles the next durable `PairMarkersFile` payload. */
function _buildNextPairMarkers(options: {
  runId: string;
  completedPairs: PairMarkersFile["completedPairs"];
  invalidGroupsByPair: ReadonlyMap<string, number[]>;
  slotReservations: readonly SlotReservation[];
  ownershipRecords: readonly OwnershipRecord[];
}): PairMarkersFile {
  return {
    schemaVersion: 1,
    runId: options.runId,
    completedPairs: options.completedPairs,
    invalidGroups: Object.fromEntries(options.invalidGroupsByPair.entries()),
    ...(options.slotReservations.length > 0
      ? { slotReservations: [...options.slotReservations] }
      : {}),
    ...(options.ownershipRecords.length > 0
      ? { ownershipRecords: [...options.ownershipRecords] }
      : {}),
  };
}

/** Groups persisted attempts and reconciles valid vs invalid groups. */
function _reconcileAttemptGroups(options: {
  runId: string;
  attempts: readonly Attempt[];
  slotReservations: readonly SlotReservation[];
  ownershipRecords: readonly OwnershipRecord[];
  existingMarkers?: Readonly<PairMarkersFile>;
}): RecoveredGroupMaps {
  const grouped = _groupAttemptsByPairAndGroup(options.attempts);
  const completedPairGroups = new Map<string, number>();
  const completedRowsByPair = new Map<string, Attempt[]>();
  const invalidGroupsByPair = new Map<string, number[]>();
  const completedMarkers: PairMarkersFile["completedPairs"] = {};
  grouped.forEach((rows) => {
    const { pairId } = rows[0]!.slot;
    const group = rows[0]!.attemptGroup;
    const outerVerifierOk =
      pairId !== SMOKE_OUTER_PAIR_ID || hasActualHarborVerifierExecution(rows);
    if (normalizePairRows(rows).ok && outerVerifierOk) {
      if (completedPairGroups.has(pairId)) {
        throw new Error(`Duplicate valid attempt groups for pair ${pairId}.`);
      }
      completedPairGroups.set(pairId, group);
      completedRowsByPair.set(pairId, rows);
      completedMarkers[pairId] = {
        attemptGroup: group,
        pairSha256: _computePairSha256(rows),
      };
      return;
    }
    _recordInvalidGroup(invalidGroupsByPair, pairId, group);
  });
  _assertExistingMarkersIntact(options.existingMarkers, completedMarkers);
  return {
    completedPairGroups,
    completedRowsByPair,
    invalidGroupsByPair,
    nextMarkers: _buildNextPairMarkers({
      runId: options.runId,
      completedPairs: completedMarkers,
      invalidGroupsByPair,
      slotReservations: options.slotReservations,
      ownershipRecords: options.ownershipRecords,
    }),
  };
}

/** Promotes L3/L4 gates when recovered pairs prove gate completion. */
function _promoteRecoveredGates(options: {
  campaign: Readonly<Campaign>;
  completedRowsByPair: ReadonlyMap<string, Attempt[]>;
  summary: Readonly<Summary>;
}): { updated: Campaign; changed: boolean } {
  const innerSmokeDone = options.completedRowsByPair.has(SMOKE_INNER_PAIR_ID);
  const outerSmokeRows =
    options.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const outerSmokeVerified = hasActualHarborVerifierExecution(outerSmokeRows);
  const nextL3 =
    innerSmokeDone && outerSmokeVerified ? "passed" : options.campaign.gates.L3;
  const fullVerified =
    options.summary.complete &&
    options.summary.completedPairs === 11 &&
    options.summary.tiers.inner.validPairs === 8 &&
    options.summary.tiers.outer.validPairs === 3;
  const nextL4 = fullVerified ? "passed" : options.campaign.gates.L4;
  const changed =
    nextL3 !== options.campaign.gates.L3 ||
    nextL4 !== options.campaign.gates.L4;
  return {
    updated: {
      ...options.campaign,
      gates: { ...options.campaign.gates, L3: nextL3, L4: nextL4 },
    },
    changed,
  };
}

type PersistRecoveryOptions = {
  canonicalOut: string;
  runtimeDir: string;
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  attempts: readonly Attempt[];
  existingMarkers?: Readonly<PairMarkersFile>;
  reconciled: Readonly<RecoveredGroupMaps>;
  repoRoot: string;
};

/** Persists recovered markers, summary, and promoted campaign gates. */
async function _persistRecoveryUpdates(
  options: Readonly<PersistRecoveryOptions>,
): Promise<{ campaign: Campaign; summary: Summary }> {
  const hasMarkerState =
    options.attempts.length > 0 || options.existingMarkers !== undefined;
  const markersChanged =
    hasMarkerState &&
    canonicalizeJson(options.reconciled.nextMarkers) !==
      canonicalizeJson(options.existingMarkers ?? null);
  if (markersChanged) {
    await writePairMarkersAtomic(
      options.runtimeDir,
      options.reconciled.nextMarkers,
    );
  }
  const summary = buildReport({
    campaign: options.campaign,
    resources: options.resources,
    attempts: options.attempts,
    root: options.repoRoot,
  });
  if (markersChanged && options.attempts.length > 0) {
    await saveEvidence({
      out: options.canonicalOut,
      kind: "summary",
      value: summary,
    });
  }
  const { updated, changed } = _promoteRecoveredGates({
    campaign: options.campaign,
    completedRowsByPair: options.reconciled.completedRowsByPair,
    summary,
  });
  if (changed) {
    await saveEvidence({
      out: options.canonicalOut,
      kind: "campaign",
      value: updated,
    });
  }
  return { campaign: updated, summary };
}

/** Checks runtime ownership state and cleans confirmed owned scratch dirs. */
async function _recoverRuntimeOwnership(options: {
  canonicalOut: string;
  runId: string;
}): Promise<{
  runtimeDir: string;
  existingMarkers?: PairMarkersFile;
  ownershipRecords: OwnershipRecord[];
}> {
  const runtimeDir = resolveSiblingRuntimeDir(options.canonicalOut);
  const existingMarkers = await _readOptionalPairMarkers(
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

/** Loads campaign evidence, verifies lock/pins, and cleans owned scratch. */
async function _loadValidatedCampaignForRecovery(
  out: string,
  repoRoot: string,
  options: Readonly<RecoverCampaignOptions>,
): Promise<{
  canonicalOut: string;
  runtimeDir: string;
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  existingMarkers?: PairMarkersFile;
  ownershipRecords: OwnershipRecord[];
}> {
  const { canonical: canonicalOut, exists } = await assertSafeEvidencePath(
    out,
    "campaign archive",
  );
  if (!exists) {
    throw new Error("Campaign destination does not exist; run stage first.");
  }
  await assertMachineLockClearOrOwned(options.lockPath, options.activeLock);
  const { campaign, resources, attempts } = await readEvidence(canonicalOut);
  if (campaign.gates.L1 !== "passed") {
    throw new Error("Missing gate L1 (stage); run stage before recovery.");
  }
  const manifest = await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    options.verifyRepoBaseline,
  );
  if (attempts.length > 0 && campaign.gates.L2 !== "passed") {
    throw new Error(
      "Persisted attempts require passed gate L2 (calibrate) before recovery.",
    );
  }
  verifyPersistedCalibration({ campaign, resources, manifest });
  const runtime = await _recoverRuntimeOwnership({
    canonicalOut,
    runId: campaign.runId,
  });
  return { canonicalOut, ...runtime, campaign, resources, attempts };
}

/** Validates pins and global chronological order across settled attempts. */
function _assertSettledAttemptsValid(options: {
  attempts: readonly Attempt[];
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  expectedSlots: readonly Slot[];
  repoRoot: string;
}): void {
  const schedule = loadScheduleManifest(options.repoRoot);
  _assertPersistedAttemptPins({
    attempts: options.attempts,
    campaign: options.campaign,
    resources: options.resources,
    expectedSlots: options.expectedSlots,
  });
  const chronology = validateAttemptChronology({
    attempts: options.attempts,
    schedulePairs: schedule.pairs,
  });
  if (!chronology.ok) {
    throw new Error(
      `Campaign chronological execution order invalid: ${chronology.reason}`,
    );
  }
}

/**
 * Validates persisted evidence, manifests, pins, lock state, and owned scratch,
 * atomically recovers any complete pair from two valid rows, preserves invalid
 * fault groups, and returns the full recovery snapshot.
 *
 * @param out Private campaign evidence archive directory.
 * @param options Optional repo root, lock path, and active lock handle.
 * @returns Full validated `RecoverySnapshot`.
 */
export async function inspectAndRecoverCampaign(
  out: string,
  options: Readonly<RecoverCampaignOptions> = {},
): Promise<RecoverySnapshot> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const loaded = await _loadValidatedCampaignForRecovery(
    out,
    repoRoot,
    options,
  );
  const expectedSlots = buildSchedule(loaded.campaign.contractId, {
    root: repoRoot,
  });
  const settled = await _settleUnfinishedReservations({
    canonicalOut: loaded.canonicalOut,
    runtimeDir: loaded.runtimeDir,
    repoRoot,
    campaign: loaded.campaign,
    resources: loaded.resources,
    attempts: loaded.attempts,
    expectedSlots,
    existingMarkers: loaded.existingMarkers,
  });
  _assertSettledAttemptsValid({
    attempts: settled.attempts,
    campaign: loaded.campaign,
    resources: loaded.resources,
    expectedSlots,
    repoRoot,
  });
  const reconciled = _reconcileAttemptGroups({
    runId: loaded.campaign.runId,
    attempts: settled.attempts,
    slotReservations: settled.slotReservations,
    ownershipRecords: loaded.ownershipRecords,
    existingMarkers: loaded.existingMarkers,
  });
  const persisted = await _persistRecoveryUpdates({
    ...loaded,
    attempts: settled.attempts,
    existingMarkers: loaded.existingMarkers,
    reconciled,
    repoRoot,
  });
  return {
    campaign: persisted.campaign,
    resources: loaded.resources,
    attempts: settled.attempts,
    completedPairGroups: reconciled.completedPairGroups,
    invalidGroupsByPair: reconciled.invalidGroupsByPair,
    slotReservations: settled.slotReservations,
    ownershipRecords: loaded.ownershipRecords,
    summary: persisted.summary,
    runtimeDir: loaded.runtimeDir,
    canonicalOut: loaded.canonicalOut,
  };
}

/**
 * Validates persisted campaign rows, pins, counters, pair markers, and scratch
 * ownership before native work, atomically recovering completed pairs and
 * cleaning owned interrupted scratch without deleting retained evidence.
 *
 * @param out Private campaign evidence archive directory.
 * @param options Optional repo root, lock path, and active lock handle.
 * @returns Validated (and gate-updated if recovered) `Campaign`.
 */
export async function recoverCampaign(
  out: string,
  options: Readonly<RecoverCampaignOptions> = {},
): Promise<Campaign> {
  const snapshot = await inspectAndRecoverCampaign(out, options);
  return snapshot.campaign;
}

/** Returns safe fault reason codes for an incomplete attempt row. */
export function extractSafeAttemptFaults(
  attempt: Readonly<Attempt>,
): ReasonCode[] {
  if (attempt.invalidationReasons.length > 0) {
    return [...attempt.invalidationReasons];
  }
  if (!attempt.grade.complete && attempt.grade.reasonCodes.length > 0) {
    return attempt.grade.reasonCodes.filter((code) => {
      return code !== "ok";
    });
  }
  return ["accounting_incomplete"];
}
