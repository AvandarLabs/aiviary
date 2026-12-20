import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_HOME_DIR, EVAL_PATH } from "../../barePi/barePi.ts";
import {
  getCalibrationIdFromResources,
  getConfigIdFromCalibrationStep,
} from "../../calibration/calibration.ts";
import type { CalibrationManifest } from "../../calibration/calibration.ts";
import { saveEvidence } from "../../evidence/evidence.ts";
import type {
  ArgvToken,
  Campaign,
  ObservedCount,
  Resource,
} from "../../evidence/schemas.ts";
import { loadScheduleManifest } from "../../schedule/schedule.ts";
import type { OllamaResidencyClient } from "../../supervisor/supervisor.ts";
import {
  getCampaignCleanInputHashesFromRoot,
  getCampaignSourceHashesFromRoot,
  makeSiblingRuntimeDirFromOut,
} from "../recovery.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Repository root resolved from `campaign/__tests__/`. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Shared synthetic SHA-256 digest A for tests. */
export const DIG_A = `sha256:${"a".repeat(64)}`;

/** Shared synthetic SHA-256 digest B for tests. */
export const DIG_B = `sha256:${"b".repeat(64)}`;

/** Shared synthetic 64-hex string for tests. */
export const HEX_C = "c".repeat(64);

/** Cached repo pin digests reused across campaign tests. */
export type CachedRepoPins = {
  bareId: string;
  legacyId: string;
  commonId: string;
  manifest: CalibrationManifest;
  cleanInputHashes: Campaign["cleanInputHashes"];
  sourceHashes: NonNullable<Campaign["sourceHashes"]>;
};

let cachedRepoPins: CachedRepoPins | undefined;

/** Builds an observed integer diagnostic count. */
export function obs(value: number): ObservedCount {
  return { status: "observed", value };
}

/** Builds a clean fake local Ollama residency client tracking warm calls. */
export function makeFakeOllama(calls: string[]): OllamaResidencyClient {
  let running = false;
  return {
    listTags: async () => {
      calls.push("tags");
      return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
    },
    listRunning: async () => {
      calls.push("ps");
      return running
        ? [
            {
              name: "inkling-2-mini-128k:latest",
              digest: DIG_B,
              contextLength: 131072,
            },
          ]
        : [];
    },
    warmModel: async () => {
      calls.push("warm");
      running = true;
    },
  };
}

/** Loads pinned repo IDs and live hashes once per test file. */
export async function getRepoPins(): Promise<CachedRepoPins> {
  if (cachedRepoPins !== undefined) {
    return cachedRepoPins;
  }
  const [calRaw, cleanInputHashes, sourceHashes] = await Promise.all([
    readFile(join(REPO_ROOT, "evals", "magpie", "calibration.v1.json"), "utf8"),
    getCampaignCleanInputHashesFromRoot(REPO_ROOT),
    getCampaignSourceHashesFromRoot(REPO_ROOT),
  ]);
  const manifest = JSON.parse(calRaw) as CalibrationManifest;
  cachedRepoPins = {
    bareId: manifest.bareId,
    legacyId: manifest.legacyId,
    commonId: manifest.commonId,
    manifest,
    cleanInputHashes,
    sourceHashes,
  };
  return cachedRepoPins;
}

/** Fast verified baseline check callback reusing cached `commonId`. */
export async function verifyCachedBaseline(): Promise<{ commonId: string }> {
  const pins = await getRepoPins();
  return { commonId: pins.commonId };
}

/** Builds sterile controlled env base for synthetic calibration resources. */
function _buildBaseControlledEnv(): Resource["controlledEnv"] {
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  return {
    HOME: `${launch}/home`,
    USERPROFILE: `${launch}/home`,
    XDG_CONFIG_HOME: `${launch}/xdg/config`,
    XDG_CACHE_HOME: `${launch}/xdg/cache`,
    XDG_DATA_HOME: `${launch}/xdg/data`,
    XDG_STATE_HOME: `${launch}/xdg/state`,
    TMPDIR: `${launch}/tmp`,
    TMP: `${launch}/tmp`,
    TEMP: `${launch}/tmp`,
    PI_CODING_AGENT_DIR: `${launch}/agent`,
    PI_PACKAGE_DIR: `${launch}/package`,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
}

/** Builds one synthetic calibration resource row from a manifest step. */
function _buildResourceForStep(
  stepSpec: CalibrationManifest["steps"][number],
  index: number,
  manifest: Readonly<CalibrationManifest>,
  baseEnv: Readonly<Resource["controlledEnv"]>,
): Resource {
  const controlledEnv: Resource["controlledEnv"] =
    stepSpec.label === "bare"
      ? { ...baseEnv }
      : {
          ...baseEnv,
          AIVIARY_BIRD_VERSION: manifest.legacyVersion,
          AIVIARY_BRAND_SHA256: manifest.brandEnvSha256,
        };
  const addendumBytes = stepSpec.label === "addendum" ? 400 : 0;
  const totalBytes = 4984 + addendumBytes;
  const prevTotalBytes = index === 0 ? totalBytes : 4984;
  const tokens = 900 + index * 10;
  const prevTokens = index === 0 ? tokens : 900 + (index - 1) * 10;
  return {
    schemaVersion: 1,
    arm: stepSpec.arm,
    configId: getConfigIdFromCalibrationStep(stepSpec, manifest),
    wrapperArgv: stepSpec.wrapperArgv as ArgvToken[],
    childArgv: stepSpec.childArgv as ArgvToken[],
    controlledEnv,
    orderedResources: stepSpec.orderedResources as Resource["orderedResources"],
    emptySets: {
      skills: [],
      promptTemplates: [],
      mcp: [],
      extraPlugins: [],
      projectInstructions: [],
      personalInstructions: [],
    },
    effectiveProvider: {
      provider: "ollama",
      api: "openai-completions",
      baseUrl: "http://localhost:11434/v1",
      model: "inkling-2-mini-128k",
      maxTokensField: "max_tokens",
      contextWindow: 131072,
      maxTokens: 32768,
    },
    effectiveRequestDefaults: {
      model: "inkling-2-mini-128k",
      stream: true,
      streamIncludeUsage: true,
      store: false,
      maxTokens: 32768,
    },
    omittedRequestFields: ["temperature", "seed", "top_p"],
    toolFingerprints: [{ name: "read", sha256: manifest.commonId, bytes: 684 }],
    sectionFingerprints: [{ name: "preamble", sha256: HEX_C, bytes: 126 }],
    resourceByteCounts: {
      systemPromptBytes: 2148,
      toolsTotalBytes: 2836,
      addendumBytes,
      totalBytes,
    },
    initialServerTokens: obs(tokens),
    calibrationStep: stepSpec.step,
    calibrationLabel: stepSpec.label,
    signedCalibrationDeltas: {
      bytes: obs(index === 0 ? 0 : totalBytes - prevTotalBytes),
      serverTokens: obs(index === 0 ? 0 : tokens - prevTokens),
    },
  };
}

/** Builds a synthetic `Campaign` manifest matching current repo pins. */
function _buildCampaignRecord(options: {
  pins: Readonly<CachedRepoPins>;
  resources: readonly Resource[];
  runId?: string;
  gates?: Campaign["gates"];
}): Campaign {
  const schedule = loadScheduleManifest(REPO_ROOT);
  return {
    schemaVersion: 1,
    runId: options.runId ?? "run-camp2026a",
    revision: "1".repeat(40),
    cleanInputHashes: options.pins.cleanInputHashes,
    sourceHashes: options.pins.sourceHashes,
    machineClass: "apple-silicon-arm64",
    os: "darwin",
    arch: "arm64",
    versions: {
      node: "24.19.0",
      evalNode: "26.15.0",
      pnpm: "10.30.3",
      uv: "0.9.5",
      smevals: "0.2.0",
      harbor: "0.30.0",
      pi: "1.8.0",
      piVcc: "0.13.1",
      ollamaServer: "0.40.21",
      ollamaClient: "0.40.23",
      docker: "29.5.2",
    },
    digests: {
      platform: DIG_A,
      innerImage: DIG_A,
      supervisorImage: DIG_B,
      outerImages: {
        "constraints-scheduling": DIG_A,
        "log-summary-date-ranges": DIG_A,
        "multi-source-data-merger": DIG_A,
      },
      model: DIG_B,
    },
    configuredContext: 131072,
    activeContext: 131072,
    outputLimit: 32768,
    contractId: options.pins.commonId,
    scheduleId: schedule.scheduleId,
    calibrationId: getCalibrationIdFromResources(options.resources),
    gates: options.gates ?? {
      L1: "passed",
      L2: "passed",
      L3: "pending",
      L4: "pending",
      L5: "pending",
    },
    logicalRoots: {
      inputs: "$INPUTS",
      scratch: "$SCRATCH",
      campaign: "$CAMPAIGN",
    },
  };
}

/** Seeds a staged and calibrated campaign directory outside Git. */
export async function seedCalibratedCampaign(options: {
  out: string;
  runId?: string;
  gates?: Campaign["gates"];
}): Promise<{
  campaign: Campaign;
  bareId: string;
  legacyId: string;
  commonId: string;
}> {
  const pins = await getRepoPins();
  const baseEnv = _buildBaseControlledEnv();
  const resources = pins.manifest.steps.map((stepSpec, index) => {
    return _buildResourceForStep(stepSpec, index, pins.manifest, baseEnv);
  });
  const campaign = _buildCampaignRecord({
    pins,
    resources,
    runId: options.runId,
    gates: options.gates,
  });
  await saveEvidence({ out: options.out, kind: "campaign", value: campaign });
  await saveEvidence({ out: options.out, kind: "resources", value: resources });
  const canonicalOut = await realpath(options.out);
  const runtimeDir = makeSiblingRuntimeDirFromOut(canonicalOut);
  const stagedDir = join(runtimeDir, "staged");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(stagedDir, { recursive: true, mode: 0o755 });
  await writeFile(
    join(stagedDir, "cache-manifest.json"),
    `${JSON.stringify({ schemaVersion: 1, runId: campaign.runId, entries: {} }, undefined, 2)}\n`,
    { mode: 0o600 },
  );
  return {
    campaign,
    bareId: pins.bareId,
    legacyId: pins.legacyId,
    commonId: pins.commonId,
  };
}

export { buildSyntheticAttempt } from "./campaignTestFixtures.ts";
