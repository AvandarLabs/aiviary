import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir, rmdir, unlink } from "node:fs/promises";
import { arch as hostArch, platform as hostPlatform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sha256Hex, verifyBaseline } from "../baseline/baseline.ts";
import { getCampaignSourceHashesFromRoot } from "../campaign/recovery.ts";
import { assertSafeEvidencePath, saveEvidence } from "../evidence/evidence.ts";
import {
  CAMPAIGN_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
} from "../evidence/schemas.ts";
import type { Campaign } from "../evidence/schemas.ts";
import { hashDirectoryTree } from "../fixtures/fixtures.ts";
import { loadScheduleManifest } from "../schedule/schedule.ts";
import {
  getErrorCode,
  makeSiblingRuntimeDirFromOut,
  pathExistsNoFollow,
} from "../shared/fsNoFollow.ts";
import { PINNED_OLLAMA_MODEL_DIGEST } from "../shared/ollamaClient.ts";
import { preparePrivateSiblingStagedCache } from "./stagedCache.ts";
import { readCanonicalRegularFile } from "./stageManifest.ts";
import {
  type DockerHostInfo,
  GIT_SHA_SCHEMA,
  type OllamaVersionObservation,
  type StageInputsOptions,
  type StageManifest,
} from "./stageTypes.ts";

const execFileAsync = promisify(execFile);

const EXCLUSIVE_RESERVE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const CAMPAIGN_OCCUPIED_FILES = [
  "campaign.json",
  "resources.json",
  "attempts.jsonl",
  "summary.json",
] as const;

const RUNTIME_OCCUPIED_NAMES = ["pair-markers.json", "staged"] as const;
const STAGE_RESERVATION_FILE = ".stage-reservation.lock" as const;

const INITIAL_CAMPAIGN_GATES = {
  L1: "passed",
  L2: "pending",
  L3: "pending",
  L4: "pending",
  L5: "pending",
} as const;

const CAMPAIGN_LOGICAL_ROOTS = {
  inputs: "$INPUTS",
  scratch: "$SCRATCH",
  campaign: "$CAMPAIGN",
} as const;

/** Options accepted by `buildStagedCampaign`. */
export type BuildStagedCampaignOptions = {
  repoRoot: string;
  manifest: Readonly<StageManifest>;
  hostInfo: Readonly<DockerHostInfo>;
  ollamaVersions: Readonly<OllamaVersionObservation>;
  runId?: string;
  revision?: string;
};

/** Computes clean input manifest hashes from the repository for `Campaign`. */
async function _hashRepoInputs(
  repoRoot: string,
): Promise<Campaign["cleanInputHashes"]> {
  const hashFile = async (relativePath: string): Promise<string> => {
    const full = join(repoRoot, ...relativePath.split("/"));
    return sha256Hex(await readCanonicalRegularFile(full, relativePath));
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
    hashFile("evals/magpie/bare-pi.v1.json"),
    hashFile("birds/magpie-legacy/baseline.v1.json"),
    hashFile("evals/magpie/comparison.v1.json"),
    hashFile("evals/magpie/goldens/bare-pi.v1.json"),
    hashFile("evals/magpie/goldens/magpie-legacy.v1.json"),
    hashFile("evals/magpie/inner/fixtures.v1.json"),
    hashFile("evals/magpie/outer/tasks.v1.json"),
    hashFile("evals/magpie/schedule.v1.json"),
    hashFile("evals/magpie/evidence.v1.json"),
    hashDirectoryTree(join(repoRoot, "scripts", "magpie-eval")),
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

/** Gets current Git revision (40-char hex) or validates explicit override. */
async function _getRevision(
  repoRoot: string,
  override?: string,
): Promise<string> {
  if (override !== undefined) {
    return GIT_SHA_SCHEMA.parse(override);
  }
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
  });
  return GIT_SHA_SCHEMA.parse(stdout.trim());
}

/** Maps host OS and architecture into `Campaign.machineClass`. */
function _detectMachineClass(): Campaign["machineClass"] {
  const osName = hostPlatform();
  const cpuArch = hostArch();
  if (osName === "darwin" && cpuArch === "arm64") {
    return "apple-silicon-arm64";
  }
  if (osName === "darwin" && cpuArch === "x64") {
    return "darwin-x86_64";
  }
  if (osName === "linux" && cpuArch === "arm64") {
    return "linux-arm64";
  }
  if (osName === "linux" && cpuArch === "x64") {
    return "linux-x86_64";
  }
  return "unknown-class";
}

/** Builds `versions` and `digests` blocks of `Campaign` from observed pins. */
function _buildCampaignPins(
  manifest: Readonly<StageManifest>,
  hostInfo: Readonly<DockerHostInfo>,
  ollamaVersions: Readonly<OllamaVersionObservation>,
): Pick<Campaign, "versions" | "digests"> {
  return {
    versions: {
      node: process.versions.node,
      evalNode: manifest.nodeVersion,
      pnpm: manifest.pnpmVersion,
      uv: manifest.verifierDeps.uvVersion,
      smevals: manifest.uvTools.smevals.version,
      harbor: manifest.uvTools.harbor.version,
      pi: "1.8.0",
      piVcc: "0.13.1",
      ollamaServer: ollamaVersions.server,
      ollamaClient: ollamaVersions.client,
      docker: hostInfo.dockerVersion,
    },
    digests: {
      platform: manifest.platformDigest,
      innerImage: manifest.runtime.innerImage.platformDigest,
      supervisorImage: manifest.runtime.supervisorImage.platformDigest,
      outerImages: {
        "constraints-scheduling":
          manifest.tasks["constraints-scheduling"].image.platformDigest,
        "log-summary-date-ranges":
          manifest.tasks["log-summary-date-ranges"].image.platformDigest,
        "multi-source-data-merger":
          manifest.tasks["multi-source-data-merger"].image.platformDigest,
      },
      model: PINNED_OLLAMA_MODEL_DIGEST,
    },
  };
}

/** Constructs a `CAMPAIGN_SCHEMA`-validated record after L1 checks pass. */
export async function buildStagedCampaign(
  options: Readonly<BuildStagedCampaignOptions>,
): Promise<Campaign> {
  const [baseline, cleanInputHashes, sourceHashes, revision] =
    await Promise.all([
      verifyBaseline(options.repoRoot),
      _hashRepoInputs(options.repoRoot),
      getCampaignSourceHashesFromRoot(options.repoRoot),
      _getRevision(options.repoRoot, options.revision),
    ]);
  const schedule = loadScheduleManifest(options.repoRoot);
  const runId = options.runId ?? `run-${randomBytes(6).toString("hex")}`;
  return CAMPAIGN_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId,
    revision,
    cleanInputHashes,
    sourceHashes,
    machineClass: _detectMachineClass(),
    os: hostPlatform() === "linux" ? "linux" : "darwin",
    arch: hostArch() === "x64" ? "x64" : "arm64",
    ..._buildCampaignPins(
      options.manifest,
      options.hostInfo,
      options.ollamaVersions,
    ),
    configuredContext: 131072,
    activeContext: { status: "unknown", reason: "unobserved" },
    outputLimit: 32768,
    contractId: baseline.commonId,
    scheduleId: schedule.scheduleId,
    calibrationId: { status: "pending" },
    gates: INITIAL_CAMPAIGN_GATES,
    logicalRoots: CAMPAIGN_LOGICAL_ROOTS,
  });
}

/** Finds any existing campaign evidence file inside `canonicalOut`. */
async function _findOccupiedCampaignEntry(
  canonicalOut: string,
): Promise<string | undefined> {
  if (!(await pathExistsNoFollow(canonicalOut))) {
    return undefined;
  }
  const knownHits = await Promise.all(
    CAMPAIGN_OCCUPIED_FILES.map(async (name) => {
      return (await pathExistsNoFollow(join(canonicalOut, name)))
        ? name
        : undefined;
    }),
  );
  const foundKnown = knownHits.find((name) => {
    return name !== undefined;
  });
  if (foundKnown !== undefined) {
    return foundKnown;
  }
  const entries = await readdir(canonicalOut);
  return entries[0];
}

/** Finds any existing pair marker, staged cache, or scratch in runtime dir. */
async function _findOccupiedRuntimeEntry(
  runtimeDir: string,
): Promise<string | undefined> {
  if (!(await pathExistsNoFollow(runtimeDir))) {
    return undefined;
  }
  const hits = await Promise.all(
    RUNTIME_OCCUPIED_NAMES.map(async (name) => {
      return (await pathExistsNoFollow(join(runtimeDir, name)))
        ? name
        : undefined;
    }),
  );
  const found = hits.find((name) => {
    return name !== undefined;
  });
  if (found !== undefined) {
    return found;
  }
  const scratchDir = join(runtimeDir, "scratch");
  if (await pathExistsNoFollow(scratchDir)) {
    const scratchEntries = await readdir(scratchDir);
    if (scratchEntries.length > 0) {
      return "scratch";
    }
  }
  return undefined;
}

/**
 * Verifies that `canonicalOut` and its private sibling runtime directory do
 * not already contain an existing campaign (`campaign.json`, `resources.json`,
 * `attempts.jsonl`, `summary.json`, `pair-markers.json`, or staged sibling
 * cache), failing closed before any mutation on repeat `stage`.
 *
 * @param canonicalOut Canonical destination campaign directory path.
 */
export async function assertUnoccupiedCampaignDestination(
  canonicalOut: string,
): Promise<void> {
  const runtimeDir = makeSiblingRuntimeDirFromOut(canonicalOut);
  const [occupiedOut, occupiedRuntime] = await Promise.all([
    _findOccupiedCampaignEntry(canonicalOut),
    _findOccupiedRuntimeEntry(runtimeDir),
  ]);
  const occupied = occupiedOut ?? occupiedRuntime;
  if (occupied !== undefined) {
    throw new Error(
      `Refusing to stage into occupied campaign destination: existing ${occupied} found. Use a fresh --out directory for a new campaign.`,
    );
  }
}

/** Atomically reserves a fresh stage destination against concurrent races. */
export async function reserveStageDestination(
  canonicalOut: string,
): Promise<{ release: () => Promise<void> }> {
  await assertUnoccupiedCampaignDestination(canonicalOut);
  const runtimeDir = makeSiblingRuntimeDirFromOut(canonicalOut);
  const checkedRuntime = await assertSafeEvidencePath(
    runtimeDir,
    "sibling runtime cache",
  );
  const createdRuntimeDir = !checkedRuntime.exists;
  if (createdRuntimeDir) {
    await mkdir(checkedRuntime.canonical, { recursive: true, mode: 0o700 });
  }
  await chmod(checkedRuntime.canonical, 0o700);
  const lockPath = join(checkedRuntime.canonical, STAGE_RESERVATION_FILE);
  let handle;
  try {
    handle = await open(lockPath, EXCLUSIVE_RESERVE_FLAGS, 0o600);
  } catch (error: unknown) {
    if (getErrorCode(error) === "EEXIST") {
      throw new Error(
        "Refusing to stage into occupied campaign destination: stage reservation is active.",
        { cause: error },
      );
    }
    throw error;
  }
  await handle.close();
  const release = async (): Promise<void> => {
    await unlink(lockPath).catch(() => {});
    if (createdRuntimeDir) {
      await rmdir(checkedRuntime.canonical).catch(() => {});
    }
  };
  try {
    await assertUnoccupiedCampaignDestination(canonicalOut);
    return { release };
  } catch (error: unknown) {
    await release();
    throw error;
  }
}

/** Persists verified sibling cache and `campaign.json` after L1 checks pass. */
export async function persistStagedCampaign(options: {
  stageOptions: Readonly<StageInputsOptions>;
  canonicalInputs: string;
  canonicalOut: string;
  manifest: Readonly<StageManifest>;
  campaign: Readonly<Campaign>;
}): Promise<void> {
  const { stageOptions, canonicalInputs, canonicalOut, manifest, campaign } =
    options;
  await assertUnoccupiedCampaignDestination(canonicalOut);
  await (stageOptions.prepareStagedCache ?? preparePrivateSiblingStagedCache)({
    canonicalInputs,
    canonicalOut,
    runId: campaign.runId,
    expectedArchiveSha256: {
      [manifest.runtime.workspaceArchivePath]:
        manifest.runtime.workspaceArchiveSha256,
      [manifest.uvTools.smevals.file]: manifest.uvTools.smevals.sha256,
      [manifest.uvTools.harbor.file]: manifest.uvTools.harbor.sha256,
    },
  });
  await saveEvidence({
    out: stageOptions.out,
    inputs: canonicalInputs,
    kind: "campaign",
    value: campaign,
  });
}
