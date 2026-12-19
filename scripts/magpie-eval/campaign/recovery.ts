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
import { loadCalibrationManifest } from "../calibration/calibration.ts";
import {
  assertSafeEvidencePath,
  cleanupOwnedScratch,
  formatSafeZodError,
  parseJsonStrictSafe,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import { RUN_ID_SCHEMA } from "../evidence/schemas.ts";
import type {
  Attempt,
  Campaign,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import { hashDirectoryTree } from "../fixtures/fixtures.ts";
import { normalizePairRows } from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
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

const LOCK_PAYLOAD_SCHEMA = z.strictObject({
  pid: z.number().int().positive(),
  runId: RUN_ID_SCHEMA,
  token: z.string().regex(/^[0-9a-f]{32}$/),
  acquiredAtUtc: z.string().min(1),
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
});

/** Per-campaign source SHA-256 hashes (separate from immutable arm hashes). */
export type CampaignSourceHashes = NonNullable<Campaign["sourceHashes"]>;

/** Durable atomic pair completion and invalid-group marker file format. */
export type PairMarkersFile = z.infer<typeof PAIR_MARKERS_SCHEMA>;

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

/**
 * Verifies baseline, schedule, calibration, `cleanInputHashes`, and required
 * `sourceHashes` against current repo state without silently resealing.
 *
 * @param campaign Persisted campaign manifest to verify.
 * @param repoRoot Optional repository root path.
 * @param verifyRepoBaseline Optional baseline/calibration verifier
 *   (defaults to `loadCalibrationManifest`).
 */
export async function assertCampaignPinsUnchanged(
  campaign: Readonly<Campaign>,
  repoRoot = DEFAULT_REPO_ROOT,
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>,
): Promise<void> {
  const realRoot = await realpath(repoRoot);
  const checkBaseline = verifyRepoBaseline ?? loadCalibrationManifest;
  const [calibration, cleanHashes, sourceHashes] = await Promise.all([
    checkBaseline(realRoot),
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

/** Groups persisted attempts and reconciles valid vs invalid groups. */
function _reconcileAttemptGroups(options: {
  runId: string;
  attempts: readonly Attempt[];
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
    nextMarkers: {
      schemaVersion: 1,
      runId: options.runId,
      completedPairs: completedMarkers,
      invalidGroups: Object.fromEntries(invalidGroupsByPair.entries()),
    },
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
  const markersChanged =
    options.attempts.length > 0 &&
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
  if (markersChanged) {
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
  await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    options.verifyRepoBaseline,
  );
  const runtimeDir = resolveSiblingRuntimeDir(canonicalOut);
  await cleanupOwnedScratchTree({
    runtimeDir,
    runId: campaign.runId,
    out: canonicalOut,
  });
  return { canonicalOut, runtimeDir, campaign, resources, attempts };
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
  _assertPersistedAttemptPins({
    attempts: loaded.attempts,
    campaign: loaded.campaign,
    resources: loaded.resources,
    expectedSlots,
  });
  const existingMarkers = await _readOptionalPairMarkers(
    loaded.runtimeDir,
    loaded.campaign.runId,
  );
  const reconciled = _reconcileAttemptGroups({
    runId: loaded.campaign.runId,
    attempts: loaded.attempts,
    existingMarkers,
  });
  const persisted = await _persistRecoveryUpdates({
    ...loaded,
    existingMarkers,
    reconciled,
    repoRoot,
  });
  return {
    campaign: persisted.campaign,
    resources: loaded.resources,
    attempts: loaded.attempts,
    completedPairGroups: reconciled.completedPairGroups,
    invalidGroupsByPair: reconciled.invalidGroupsByPair,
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
