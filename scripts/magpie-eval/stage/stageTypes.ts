import { z } from "zod";
import type {
  Execution,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import type { Slot } from "../schedule/schedule.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import type { L1UnconfirmedCleanup } from "./l1Controls.ts";
import type { PreparePrivateSiblingStagedCacheOptions } from "./stagedCache.ts";

/** Regex matching a lowercase 64-character hex SHA-256 digest. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Regex matching a `sha256:<hex>` content digest. */
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Regex matching a 40-character lowercase Git commit SHA. */
export const GIT_SHA_RE = /^[0-9a-f]{40}$/;

/** Regex matching a semver version string with optional prerelease tag. */
export const SEMVER_RE =
  /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[a-z0-9.]{1,24})?$/;

/** Writable UID-10001 path probed for late writes during L1 timeout control. */
export const LATE_WRITE_FILE = "/run/m2/home/.magpie-l1-late-write" as const;

/** Exact verifier Python wheel pins required for offline outer verification. */
export const REQUIRED_VERIFIER_WHEELS = [
  { name: "pytest", version: "8.4.1" },
  { name: "pytest-json-ctrf", version: "0.3.5" },
  { name: "pandas", version: "2.3.3" },
  { name: "pyarrow", version: "22.0.0" },
] as const;

/** Zod schema for a 64-char hex SHA-256 string. */
export const SHA256_SCHEMA = z.string().regex(SHA256_RE);

/** Zod schema for a `sha256:<hex>` digest string. */
export const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

/** Zod schema for a 40-char Git commit SHA string. */
export const GIT_SHA_SCHEMA = z.string().regex(GIT_SHA_RE);

const PLATFORM_SCHEMA = z.enum(["linux/arm64", "linux/amd64"]);

const PINNED_FILE_SCHEMA = z.strictObject({
  file: z.string().min(1),
  sha256: SHA256_SCHEMA,
});

const PINNED_URL_FILE_SCHEMA = z.strictObject({
  url: z.string().url(),
  file: z.string().min(1),
  sha256: SHA256_SCHEMA,
});

/** Strict Zod schema for `$INPUTS/verifier/replay-manifest.json`. */
export const REPLAY_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  urls: z.record(
    z.string().url(),
    z.strictObject({
      path: z.string().min(1),
      sha256: SHA256_SCHEMA,
    }),
  ),
});

/** Strict Zod schema for a pinned Docker image record in `stage.v1.json`. */
export const PINNED_IMAGE_SCHEMA = z.strictObject({
  imageId: DIGEST_SCHEMA,
  platformDigest: DIGEST_SCHEMA,
  archivePath: z.string().min(1),
  archiveSha256: SHA256_SCHEMA,
  layers: z.array(DIGEST_SCHEMA).min(1),
});

/** Strict Zod schema for `verify_task.py --json` output. */
export const VERIFY_TASK_JSON_SCHEMA = z.strictObject({
  harborDigest: DIGEST_SCHEMA,
  instructionSha256: SHA256_SCHEMA,
  environmentTreeSha256: SHA256_SCHEMA,
  testsTreeSha256: SHA256_SCHEMA,
  testShSha256: SHA256_SCHEMA,
});

const PINNED_OUTER_TASK_STAGE_SCHEMA = z.strictObject({
  id: z.enum(OUTER_TASK_IDS),
  harborRef: z.string().regex(/^terminal-bench\/[a-z0-9-]+$/),
  harborDigest: DIGEST_SCHEMA,
  upstreamRevision: GIT_SHA_SCHEMA,
  instructionSha256: SHA256_SCHEMA,
  environmentTreeSha256: SHA256_SCHEMA,
  testsTreeSha256: SHA256_SCHEMA,
  testShSha256: SHA256_SCHEMA,
  image: PINNED_IMAGE_SCHEMA,
});

/** Strict schema for a resolved `stage.v1.json` manifest. */
export const STAGE_MANIFEST_RESOLVED_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.literal("resolved"),
  note: z.string().min(1).optional(),
  platform: PLATFORM_SCHEMA,
  platformDigest: DIGEST_SCHEMA,
  dockerContext: z.string().min(1),
  nodeVersion: z.literal("26.15.0"),
  pnpmVersion: z.literal("10.30.3"),
  uvTools: z.strictObject({
    smevals: z.strictObject({
      version: z.literal("0.2.0"),
      file: z.string().min(1),
      sha256: SHA256_SCHEMA,
    }),
    harbor: z.strictObject({
      version: z.literal("0.30.0"),
      file: z.string().min(1),
      sha256: SHA256_SCHEMA,
    }),
  }),
  runtime: z.strictObject({
    nodeBinaryPath: z.string().min(1),
    nodeBinarySha256: SHA256_SCHEMA,
    nodeSharedLibs: z.array(PINNED_FILE_SCHEMA).optional(),
    workspaceArchivePath: z.string().min(1),
    workspaceArchiveSha256: SHA256_SCHEMA,
    innerImage: PINNED_IMAGE_SCHEMA,
    supervisorImage: PINNED_IMAGE_SCHEMA,
  }),
  verifierDeps: z.strictObject({
    uvVersion: z.literal("0.9.5"),
    pythonVersion: z.literal("3.13"),
    aptCurl: PINNED_FILE_SCHEMA,
    aptPackagesIndex: PINNED_FILE_SCHEMA,
    aptReposByCodename: z
      .record(
        z.string().regex(/^[a-z0-9-]+$/),
        z.strictObject({
          aptCurl: PINNED_FILE_SCHEMA,
          aptPackagesIndex: PINNED_FILE_SCHEMA,
        }),
      )
      .optional(),
    uvInstaller: PINNED_URL_FILE_SCHEMA,
    uvDistribution: PINNED_URL_FILE_SCHEMA,
    pythonArchive: PINNED_FILE_SCHEMA,
    wheels: z.strictObject({
      pytest: z.strictObject({
        version: z.literal("8.4.1"),
        file: z.string().min(1),
        sha256: SHA256_SCHEMA,
      }),
      "pytest-json-ctrf": z.strictObject({
        version: z.literal("0.3.5"),
        file: z.string().min(1),
        sha256: SHA256_SCHEMA,
      }),
      pandas: z.strictObject({
        version: z.literal("2.3.3"),
        file: z.string().min(1),
        sha256: SHA256_SCHEMA,
      }),
      pyarrow: z.strictObject({
        version: z.literal("22.0.0"),
        file: z.string().min(1),
        sha256: SHA256_SCHEMA,
      }),
    }),
  }),
  tasks: z.strictObject({
    "constraints-scheduling": PINNED_OUTER_TASK_STAGE_SCHEMA,
    "log-summary-date-ranges": PINNED_OUTER_TASK_STAGE_SCHEMA,
    "multi-source-data-merger": PINNED_OUTER_TASK_STAGE_SCHEMA,
  }),
  reproductionCommands: z.record(z.string(), z.string().min(1)),
});

/** Loose schema matching the checked-in unresolved `stage.v1.json` template. */
export const STAGE_MANIFEST_UNRESOLVED_SCHEMA = z.looseObject({
  schemaVersion: z.literal(1),
  status: z.literal("unresolved"),
});

/** Resolved version 1 staging manifest validated before L1 completion. */
export type StageManifest = z.infer<typeof STAGE_MANIFEST_RESOLVED_SCHEMA>;

/** Either a resolved staging manifest or the checked-in unresolved template. */
export type AnyStageManifest =
  | StageManifest
  | z.infer<typeof STAGE_MANIFEST_UNRESOLVED_SCHEMA>;

/** Observed host Docker daemon metadata verified during offline stage. */
export type DockerHostInfo = {
  platform: string;
  dockerVersion: string;
  composeAvailable: boolean;
  context: string;
};

/** Observed Docker image metadata verified against pinned manifest digests. */
export type DockerImageInfo = {
  imageId: string;
  digest: string;
  platform: string;
  layers: string[];
};

/** Injectable Docker host/image inspector for offline stage verification. */
export type DockerStageInspector = {
  getHostInfo: () => Promise<DockerHostInfo>;
  inspectImage: (imageRef: string) => Promise<DockerImageInfo>;
};

/** Observed Harbor content digest and component hashes for a staged task. */
export type VerifiedTaskHashes = {
  harborDigest: string;
  instructionSha256: string;
  environmentTreeSha256: string;
  testsTreeSha256: string;
  testShSha256: string;
};

/** Injectable staged task verifier (defaults to `verify_task.py`). */
export type StagedTaskVerifier = (
  taskDir: string,
  taskId: (typeof OUTER_TASK_IDS)[number],
) => Promise<VerifiedTaskHashes>;

/** Observed outcome of an offline negative or positive verifier control run. */
export type VerifierControlOutcome = {
  bootstrapOk: boolean;
  collected: number;
  passed: number;
  failed: number;
  reward: number | null;
  testShBeforeSha256: string;
  testShAfterSha256: string;
};

/** Parameters passed to an offline positive/negative verifier control. */
export type VerifierControlRequest = {
  taskId: (typeof OUTER_TASK_IDS)[number];
  taskDir: string;
  imageId: string;
  mode: "negative" | "positive";
};

/** Injectable offline control runner verifying test execution per image. */
export type VerifierControlRunner = (
  request: Readonly<VerifierControlRequest>,
) => Promise<VerifierControlOutcome>;

/** Result of one L1 control suite check. */
export type L1ControlVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: ReasonCode;
      unconfirmedCleanup?: L1UnconfirmedCleanup;
    };

/** Required L1 suite controls executed before `gates.L1` can be passed. */
export type StageL1SuiteControls = {
  runInnerControls: () => Promise<L1ControlVerdict>;
  runHarborAdapterTests: () => Promise<L1ControlVerdict>;
  runIsolationAndEnvControls: () => Promise<L1ControlVerdict>;
  runForcedTimeoutControl: (
    context: Readonly<{
      toolPath?: string;
      dockerHost?: string;
      dockerComposePluginPath?: string;
      uvPythonInstallDir?: string;
    }>,
  ) => Promise<L1ControlVerdict>;
};

/** Observed local Ollama server and client semver versions. */
export type OllamaVersionObservation = {
  server: string;
  client: string;
};

/** Input to `classifyVerifierControl` validating one control job outcome. */
export type ClassifyVerifierControlOptions = VerifierControlOutcome & {
  mode: "negative" | "positive";
  expectedTestShSha256: string;
};

/** Options accepted by `stageInputs`. */
export type StageInputsOptions = {
  inputs: string;
  out: string;
  manifestPath?: string;
  repoRoot?: string;
  runId?: string;
  revision?: string;
  upstream?: URL;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  ollamaVersions?: Readonly<OllamaVersionObservation>;
  dockerInspector?: Readonly<DockerStageInspector>;
  taskVerifier?: StagedTaskVerifier;
  controlRunner?: VerifierControlRunner;
  suiteControls?: Partial<StageL1SuiteControls>;
  prepareStagedCache?: (
    options: Readonly<PreparePrivateSiblingStagedCacheOptions>,
  ) => Promise<unknown>;
};

/** Options for building a sterile offline `uv` environment during L1 stage. */
export type BuildOfflineStageUvEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  path?: string;
};

/** Minimal Attempt projection checked by `classifyForcedTimeoutControl`. */
export type ForcedTimeoutControlRow = {
  valid: boolean;
  invalidationReasons?: readonly ReasonCode[];
  execution: {
    supervisorTimeout: Execution["supervisorTimeout"];
    nativeTimeout: Execution["nativeTimeout"];
    requests?: ObservedCount;
    turns?: ObservedCount;
    counterSource?: Execution["counterSource"];
    coverage?: Execution["coverage"];
    terminalReason?: Execution["terminalReason"];
  };
  grade: {
    complete: boolean;
    timedPass: boolean;
  };
};

/** Input parameters for building forced-timeout outer control options. */
export type BuildForcedTimeoutOuterOptionsInput = {
  slot: Readonly<Slot>;
  inputsDir: string;
  jobsDir: string;
  repoRoot: string;
  uvCacheDir: string;
  stagedRuntime: string;
  manifest: Readonly<StageManifest>;
  probe: { beforeBytes: number; lateWrites: number };
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  uvPythonInstallDir?: string;
};
