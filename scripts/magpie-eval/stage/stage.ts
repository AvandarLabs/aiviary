import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  arch as hostArch,
  homedir,
  platform as hostPlatform,
  tmpdir,
  userInfo,
} from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { sha256Hex, verifyBaseline } from "../baseline/baseline.ts";
import { EXPECTED_MODEL_DIGEST } from "../calibration/calibration.ts";
import {
  computeCampaignSourceHashes,
  resolveSiblingRuntimeDir,
} from "../campaign/recovery.ts";
import { assertSafeEvidencePath, saveEvidence } from "../evidence/evidence.ts";
import {
  CAMPAIGN_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
} from "../evidence/schemas.ts";
import type {
  Campaign,
  Execution,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import {
  hashDirectoryTree,
  loadAllFixtures,
  stagePublicFixture,
} from "../fixtures/fixtures.ts";
import {
  gradeFixture,
  inspectLocalDirectoryTree,
  snapshotFixture,
} from "../innerGrade/innerGrade.ts";
import { parseVerifierTestCounts, runOuter } from "../outer/outer.ts";
import type { RunOuterOptions } from "../outer/outer.ts";
import { resolveLocalUpstream } from "../relay/relay.ts";
import {
  buildSchedule,
  loadOuterTasks,
  loadScheduleManifest,
  OUTER_TASK_IDS,
  OUTER_TASKS,
} from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  buildDefaultHostToolPath,
  buildDockerControlArgv,
  buildWorkerAppProvisionArgs,
  buildWorkerAppWritePreflightArgv,
  createDockerDriver,
  createDockerMountTempDir,
  resolveDockerMountTempRoot,
  resolveUvPythonInstallDir,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";
import type { MonotonicClock } from "../supervisor/supervisor.ts";
import {
  L1_CLEANUP_RECOVERY_FILENAME,
  runLiveIsolationAndEnvControls,
} from "./l1Controls.ts";
import type { L1UnconfirmedCleanup } from "./l1Controls.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[a-z0-9.]{1,24})?$/;
const FORCED_TIMEOUT_CONTROL_MS = 2_500 as const;
const LATE_WRITE_PROBE_MS = 350 as const;
const REPLAY_CONTAINER_ROOT = "/run/m2/verifier-replay" as const;

/** Writable UID-10001 path probed for late writes during L1 forced-timeout control. */
export const LATE_WRITE_FILE = "/run/m2/home/.magpie-l1-late-write" as const;

const DETACHED_WRITER_CMD =
  'printf \'{"type":"session","id":"l1-timeout-control"}\\n{"type":"agent_start"}\\n\'; (while true; do printf x >> /run/m2/home/.magpie-l1-late-write; sleep 0.05; done) & sleep 300';

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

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

/** Exact verifier Python wheel pins required for offline outer verification. */
export const REQUIRED_VERIFIER_WHEELS = [
  { name: "pytest", version: "8.4.1" },
  { name: "pytest-json-ctrf", version: "0.3.5" },
  { name: "pandas", version: "2.3.3" },
  { name: "pyarrow", version: "22.0.0" },
] as const;

const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);
const GIT_SHA_SCHEMA = z.string().regex(GIT_SHA_RE);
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

const REPLAY_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  urls: z.record(
    z.string().url(),
    z.strictObject({
      path: z.string().min(1),
      sha256: SHA256_SCHEMA,
    }),
  ),
});

const PINNED_IMAGE_SCHEMA = z.strictObject({
  imageId: DIGEST_SCHEMA,
  platformDigest: DIGEST_SCHEMA,
  archivePath: z.string().min(1),
  archiveSha256: SHA256_SCHEMA,
  layers: z.array(DIGEST_SCHEMA).min(1),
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

/** Strict schema for a resolved `stage.v1.json` manifest (aligned with template). */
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

const STAGE_MANIFEST_UNRESOLVED_SCHEMA = z.looseObject({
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

/** Observed Harbor content digest and component hashes for a staged outer task. */
export type VerifiedTaskHashes = {
  harborDigest: string;
  instructionSha256: string;
  environmentTreeSha256: string;
  testsTreeSha256: string;
  testShSha256: string;
};

/** Injectable staged task verifier (defaults to `evals/magpie/outer/verify_task.py`). */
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

/** Parameters passed to an offline positive/negative verifier control runner. */
export type VerifierControlRequest = {
  taskId: (typeof OUTER_TASK_IDS)[number];
  taskDir: string;
  imageId: string;
  mode: "negative" | "positive";
};

/** Injectable offline control runner verifying real test execution per image. */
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

/** Required L1 suite controls executed before `gates.L1` can be marked passed. */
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

/** Context passed to `beforePersistCampaign` with verified archive digests. */
export type BeforePersistCampaignContext = {
  expectedArchiveSha256: Readonly<Record<string, string>>;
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
  beforePersistCampaign?: (
    campaign: Readonly<Campaign>,
    context?: Readonly<BeforePersistCampaignContext>,
  ) => Promise<void>;
};

const VERIFY_TASK_JSON_SCHEMA = z.strictObject({
  harborDigest: DIGEST_SCHEMA,
  instructionSha256: SHA256_SCHEMA,
  environmentTreeSha256: SHA256_SCHEMA,
  testsTreeSha256: SHA256_SCHEMA,
  testShSha256: SHA256_SCHEMA,
});

const DOCKER_IMAGE_INSPECT_SCHEMA = z.looseObject({
  Id: z.string().min(1),
  RepoDigests: z.array(z.string()).nullable().optional(),
  Os: z.string().min(1),
  Architecture: z.string().min(1),
  RootFS: z
    .looseObject({
      Layers: z.array(z.string()).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const OLLAMA_API_VERSION_SCHEMA = z.looseObject({
  version: z.string().regex(SEMVER_RE),
});

/** Options for building a sterile offline `uv` environment during L1 stage. */
export type BuildOfflineStageUvEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  path?: string;
};

/**
 * Builds a sterile offline `uv` environment for L1 task verification and
 * Harbor adapter unittests without inheriting ambient host credentials.
 *
 * @param options Empty HOME, staged Harbor uv cache dir, and optional paths.
 * @returns Controlled environment map passed to `uv`.
 */
export function buildOfflineStageUvEnv(
  options: Readonly<BuildOfflineStageUvEnvOptions>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.emptyHome,
    UV_OFFLINE: "1",
    UV_NO_CONFIG: "1",
    UV_PYTHON_DOWNLOADS: "never",
    UV_CACHE_DIR: options.uvCacheDir,
    PATH: options.path ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
  };
  if (options.uvPythonInstallDir !== undefined) {
    env.UV_PYTHON_INSTALL_DIR = options.uvPythonInstallDir;
  }
  if (options.uvToolDir !== undefined) {
    env.UV_TOOL_DIR = options.uvToolDir;
  }
  return env;
}

/**
 * Parses and validates raw `docker image inspect --format '{{json .}}'` JSON
 * against `DOCKER_IMAGE_INSPECT_SCHEMA` (rejecting corrupt JSON or `null`).
 * Normalizes `digest` to `Id` so `stageInputs` agrees with `prepare.sh`
 * whether `RepoDigests` is populated or empty after `docker image load`.
 *
 * @param stdout Raw JSON stdout from `docker image inspect`.
 * @returns Validated `DockerImageInfo`.
 */
export function parseDockerImageInspectJson(stdout: string): DockerImageInfo {
  const parsed = DOCKER_IMAGE_INSPECT_SCHEMA.parse(JSON.parse(stdout));
  return {
    imageId: parsed.Id,
    digest: parsed.Id,
    platform: `${parsed.Os}/${parsed.Architecture}`,
    layers: parsed.RootFS?.Layers ?? [],
  };
}

/**
 * Validates parsed JSON from local Ollama `GET /api/version` with Zod.
 *
 * @param raw Unknown parsed JSON value returned by `/api/version`.
 * @returns Validated Ollama server semver string.
 */
export function parseOllamaApiVersionJson(raw: unknown): string {
  return OLLAMA_API_VERSION_SCHEMA.parse(raw).version;
}

/** Reads a verified non-symlink regular file without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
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

/** Resolves a safe relative asset path inside `inputsDir` and checks SHA-256. */
async function _verifyPinnedFile(
  inputsDir: string,
  relPath: string,
  expectedSha256: string,
  label: string,
): Promise<void> {
  if (
    relPath === "" ||
    isAbsolute(relPath) ||
    relPath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(`Invalid relative asset path for ${label}.`);
  }
  const fullPath = join(inputsDir, ...relPath.split("/"));
  const bytes = await _readRegularNoFollow(fullPath, label);
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for staged asset ${label}.`);
  }
}

/**
 * Loads `stage.v1.json` without following symlinks (`lstat` before `realpath`),
 * accepting either a fully resolved manifest or the checked-in unresolved template.
 *
 * @param manifestPath Absolute non-symlink path to `stage.v1.json`.
 * @returns Validated resolved or unresolved stage manifest.
 */
export async function loadStageManifest(
  manifestPath: string,
): Promise<AnyStageManifest> {
  const stats = await lstat(manifestPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("stage.v1.json must be a regular non-symlink file.");
  }
  if ((await realpath(manifestPath)) !== manifestPath) {
    throw new Error("stage.v1.json traversed an unexpected symlink.");
  }
  const bytes = await _readRegularNoFollow(manifestPath, "stage.v1.json");
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  const unresolved = STAGE_MANIFEST_UNRESOLVED_SCHEMA.safeParse(raw);
  if (unresolved.success) {
    return unresolved.data;
  }
  const resolved = STAGE_MANIFEST_RESOLVED_SCHEMA.safeParse(raw);
  if (!resolved.success) {
    throw new Error("stage.v1.json failed strict schema validation.");
  }
  return resolved.data;
}

/**
 * Classifies one offline positive or negative verifier control run. A bootstrap
 * failure, tampered `tests/test.sh`, missing reward, or zero collected tests
 * (even with reward 0) is strictly classified as an infrastructure failure.
 *
 * @param options Control mode, expected `tests/test.sh` hash, and observed counts.
 * @returns `{ ok: true }` when valid, else `{ ok: false, reason }`.
 */
export function classifyVerifierControl(
  options: Readonly<ClassifyVerifierControlOptions>,
): L1ControlVerdict {
  if (
    options.testShBeforeSha256 !== options.expectedTestShSha256 ||
    options.testShAfterSha256 !== options.expectedTestShSha256
  ) {
    return { ok: false, reason: "pin_mismatch" };
  }
  if (!options.bootstrapOk) {
    return { ok: false, reason: "bootstrap_failed" };
  }
  if (options.collected <= 0) {
    return { ok: false, reason: "no_tests_collected" };
  }
  if (options.reward === null) {
    return { ok: false, reason: "missing_reward" };
  }
  if (options.mode === "negative") {
    return options.reward === 0 && options.failed > 0
      ? { ok: true }
      : { ok: false, reason: "staging_failed" };
  }
  return options.reward === 1 &&
    options.failed === 0 &&
    options.passed === options.collected
    ? { ok: true }
    : { ok: false, reason: "staging_failed" };
}

/** Default Docker inspector querying local Docker daemon and Compose. */
function _createDefaultDockerInspector(): DockerStageInspector {
  return {
    getHostInfo: async () => {
      const [{ stdout: verOut }, { stdout: ctxOut }] = await Promise.all([
        execFileAsync("docker", [
          "version",
          "--format",
          "{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}",
        ]),
        execFileAsync("docker", ["context", "show"]),
      ]);
      await execFileAsync("docker", ["compose", "version"]);
      const [platform = "", dockerVersion = ""] = verOut.trim().split(/\s+/);
      return {
        platform,
        dockerVersion,
        composeAvailable: true,
        context: ctxOut.trim(),
      };
    },
    inspectImage: async (imageRef) => {
      const { stdout } = await execFileAsync("docker", [
        "image",
        "inspect",
        "--format",
        "{{json .}}",
        imageRef,
      ]);
      return parseDockerImageInspectJson(stdout);
    },
  };
}

/** Default task verifier invoking `evals/magpie/outer/verify_task.py` offline. */
function _createDefaultTaskVerifier(
  repoRoot: string,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): StagedTaskVerifier {
  const scriptPath = join(
    repoRoot,
    "evals",
    "magpie",
    "outer",
    "verify_task.py",
  );
  return async (taskDir) => {
    const env = await getOfflineUvEnv();
    const { stdout } = await execFileAsync(
      "uv",
      [
        "run",
        "--offline",
        "--no-project",
        "--with",
        "harbor==0.30.0",
        "python",
        "-B",
        scriptPath,
        "--task-dir",
        taskDir,
        "--json",
      ],
      { env },
    );
    return VERIFY_TASK_JSON_SCHEMA.parse(JSON.parse(stdout));
  };
}

type RunOneInnerControlOptions = {
  repoRoot: string;
  workRoot: string;
  imageDigest: string;
  nodeBinDirHost: string;
  fixture: Awaited<ReturnType<typeof loadAllFixtures>>[number];
  applyRef: boolean;
};

/** Runs one buggy or reference inner grading control inside `innerImage`. */
async function _runOneInnerControl(
  options: Readonly<RunOneInnerControlOptions>,
) {
  const { fixture, applyRef } = options;
  const label = applyRef ? "pos" : "neg";
  const ctrDir = join(options.workRoot, `${fixture.id}-${label}-ctr`);
  const runDir = join(options.workRoot, `${fixture.id}-${label}-run`);
  await mkdir(runDir, { mode: 0o700 });
  await stagePublicFixture({ fixture, destination: ctrDir });
  if (applyRef) {
    const target = join(ctrDir, ...fixture.allowedPath.split("/"));
    await writeFile(target, await readFile(fixture.referencePath), {
      mode: 0o644,
    });
    await chmod(target, 0o644);
  }
  await snapshotFixture({
    id: fixture.id,
    containerId: `l1-${fixture.id}-${label}`,
    runDir,
    repoRoot: options.repoRoot,
    driver: {
      confirmStopped: async () => {},
      inspectContainerTree: (_id, allowedPath) => {
        return inspectLocalDirectoryTree(ctrDir, allowedPath);
      },
    },
  });
  return gradeFixture({
    id: fixture.id,
    runDir,
    imageDigest: options.imageDigest,
    nodeBinDirHost: options.nodeBinDirHost,
    repoRoot: options.repoRoot,
  });
}

/** Runs default offline inner buggy/reference controls inside `innerImage`. */
async function _runDefaultInnerControls(options: {
  repoRoot: string;
  inputsDir: string;
  imageDigest: string;
}): Promise<L1ControlVerdict> {
  const fixtures = await loadAllFixtures(options.repoRoot);
  const workRoot = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-l1-inner-")),
  );
  const nodeBinDirHost = join(options.inputsDir, "runtime", "bin");
  try {
    const verdicts = await Promise.all(
      fixtures.map(async (fixture) => {
        const [neg, pos] = await Promise.all([
          _runOneInnerControl({
            ...options,
            workRoot,
            nodeBinDirHost,
            fixture,
            applyRef: false,
          }),
          _runOneInnerControl({
            ...options,
            workRoot,
            nodeBinDirHost,
            fixture,
            applyRef: true,
          }),
        ]);
        return (
          neg.complete && neg.reward === 0 && pos.complete && pos.reward === 1
        );
      }),
    );
    return verdicts.every(Boolean)
      ? { ok: true }
      : { ok: false, reason: "grader_failed" };
  } catch {
    return { ok: false, reason: "grader_failed" };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

/** Runs `test_magpie_harbor.py` via the exact pinned offline Harbor unittest CLI. */
async function _runDefaultHarborAdapterTests(
  repoRoot: string,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): Promise<L1ControlVerdict> {
  try {
    const env = await getOfflineUvEnv();
    await execFileAsync(
      "uv",
      [
        "run",
        "--offline",
        "--no-project",
        "--with",
        "harbor==0.30.0",
        "python",
        "-B",
        "-m",
        "unittest",
        "discover",
        "-s",
        join(repoRoot, "evals", "magpie", "outer"),
        "-p",
        "test_magpie_harbor.py",
      ],
      { cwd: repoRoot, env },
    );
    return { ok: true };
  } catch {
    return { ok: false, reason: "staging_failed" };
  }
}

type PrepareOuterControlContainerOptions = {
  containerName: string;
  repoRoot: string;
  inputsDir: string;
  request: Readonly<VerifierControlRequest>;
};

const OUTER_CONTROL_SOLVE_ENV = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "TZ=UTC",
  "LANG=C.UTF-8",
  "LC_ALL=C.UTF-8",
  "TERM=dumb",
  "NO_COLOR=1",
  "HOME=/run/m2/home",
  "TMPDIR=/run/m2/home",
] as const;

/** Builds positive-control solution copy, UID-10001 solve, and cleanup cmds. */
function _buildPositiveControlCommands(
  containerName: string,
  taskDir: string,
): ReadonlyArray<readonly [string, string[]]> {
  return [
    ["docker", ["exec", "-u", "0", containerName, "mkdir", "-p", "/solution"]],
    [
      "docker",
      ["cp", `${join(taskDir, "solution")}/.`, `${containerName}:/solution/`],
    ],
    [
      "docker",
      ["exec", "-u", "0", containerName, "chmod", "-R", "a+rX", "/solution"],
    ],
    [
      "docker",
      [
        "exec",
        "-u",
        WORKER_UID_GID,
        "-w",
        "/app",
        containerName,
        "/usr/bin/env",
        "-i",
        ...OUTER_CONTROL_SOLVE_ENV,
        "bash",
        "/solution/solve.sh",
      ],
    ],
    ["docker", ["exec", "-u", "0", containerName, "rm", "-rf", "/solution"]],
  ];
}

/** Builds effective Harbor container launch, `/app` provision, and preflight. */
function _buildControlContainerBootstrapCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const { containerName, request } = options;
  return [
    [
      "docker",
      [
        "run",
        "-d",
        "--name",
        containerName,
        "--network",
        "none",
        "--workdir",
        "/app",
        "--security-opt",
        "no-new-privileges:true",
        "--tmpfs",
        "/run/m2/home:rw,nosuid,nodev,mode=0700,uid=10001,gid=10001",
        request.imageId,
        "sleep",
        "300",
      ],
    ],
    [
      "docker",
      buildDockerControlArgv(containerName, buildWorkerAppProvisionArgs()),
    ],
    [
      "docker",
      buildWorkerAppWritePreflightArgv(containerName, ".magpie-preflight-l1"),
    ],
  ];
}

/** Builds post-solution verifier replay and `/tests` staging commands. */
function _buildControlVerifierStageCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const { containerName, request } = options;
  const replayPy = join(
    options.repoRoot,
    "evals",
    "magpie",
    "outer",
    "replay.py",
  );
  return [
    [
      "python3",
      [
        "-B",
        replayPy,
        "install-container",
        "--stop-confirmed",
        "--container-id",
        containerName,
        "--bundle",
        join(options.inputsDir, "verifier"),
      ],
    ],
    [
      "docker",
      [
        "exec",
        "-u",
        "0",
        containerName,
        "mkdir",
        "-p",
        "/tests",
        "/logs/verifier",
      ],
    ],
    [
      "docker",
      ["cp", `${join(request.taskDir, "tests")}/.`, `${containerName}:/tests/`],
    ],
  ];
}

/**
 * Builds the ordered setup commands for one offline outer control container:
 * starts the container in the effective Harbor environment, provisions `/app`
 * for `10001:10001`, runs disposable write-and-remove preflight as `10001`,
 * runs positive `/solution/solve.sh` under UID `10001:10001` with sterile
 * `env -i` before removing `/solution`, and only then stages verifier replay
 * and `/tests`.
 *
 * @param options Container name, repo root, inputs root, and control request.
 * @returns Ordered list of `[command, argv]` tuples.
 */
export function buildOuterControlPrepCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const bootstrap = _buildControlContainerBootstrapCommands(options);
  const verifierStage = _buildControlVerifierStageCommands(options);
  return options.request.mode === "positive"
    ? [
        ...bootstrap,
        ..._buildPositiveControlCommands(
          options.containerName,
          options.request.taskDir,
        ),
        ...verifierStage,
      ]
    : [...bootstrap, ...verifierStage];
}

/**
 * Builds offline `docker exec` arguments for running unchanged `/tests/test.sh`
 * with strict `UV_OFFLINE`, `UV_NO_INDEX`, `UV_NO_CONFIG`, and `UV_PYTHON_DOWNLOADS`.
 *
 * @param containerName Prepared offline control container ID or name.
 * @returns Argument vector passed to `docker`.
 */
export function buildOuterControlVerifierExecArgs(
  containerName: string,
): string[] {
  return [
    "exec",
    "-e",
    "UV_OFFLINE=1",
    "-e",
    "UV_NO_INDEX=1",
    "-e",
    "UV_NO_CONFIG=1",
    "-e",
    "UV_PYTHON_DOWNLOADS=never",
    "-e",
    "UV_FIND_LINKS=/run/m2/verifier-replay/wheels",
    "-e",
    "UV_CACHE_DIR=/run/m2/verifier-replay/uv-cache",
    "-e",
    "UV_PYTHON_INSTALL_DIR=/run/m2/verifier-replay/python",
    containerName,
    "bash",
    "/tests/test.sh",
  ];
}

/** Starts an offline control container, installs replay bundle, copies tests. */
async function _prepareOuterControlContainer(
  options: Readonly<PrepareOuterControlContainerOptions>,
): Promise<void> {
  const commands = buildOuterControlPrepCommands(options);
  await commands.reduce(async (previous, [command, argv]) => {
    await previous;
    await execFileAsync(command, argv);
  }, Promise.resolve());
}

/** Runs unchanged `/tests/test.sh` offline inside the prepared control container. */
async function _execOuterControlVerifier(
  containerName: string,
): Promise<{ stdout: string; reward: number | null }> {
  const { stdout } = await execFileAsync(
    "docker",
    buildOuterControlVerifierExecArgs(containerName),
  ).catch((err: unknown) => {
    return { stdout: String((err as { stdout?: unknown })?.stdout ?? "") };
  });
  const rewardRaw = await execFileAsync("docker", [
    "exec",
    containerName,
    "cat",
    "/logs/verifier/reward.txt",
  ]).catch(() => {
    return { stdout: "" };
  });
  const parsedReward = Number(rewardRaw.stdout.trim());
  const reward =
    rewardRaw.stdout.trim() !== "" && Number.isFinite(parsedReward)
      ? parsedReward
      : null;
  return { stdout, reward };
}

/** Runs one offline outer positive/negative Docker control with `replay.py`. */
async function _runDefaultOuterControl(options: {
  repoRoot: string;
  inputsDir: string;
  request: Readonly<VerifierControlRequest>;
}): Promise<VerifierControlOutcome> {
  const { request } = options;
  const testShPath = join(request.taskDir, "tests", "test.sh");
  const testShBeforeSha256 = sha256Hex(await readFile(testShPath));
  const containerName = `magpie-l1-${request.taskId}-${request.mode}-${randomBytes(4).toString("hex")}`;
  try {
    await _prepareOuterControlContainer({ ...options, containerName });
    const { stdout, reward } = await _execOuterControlVerifier(containerName);
    const counts = parseVerifierTestCounts({ stdoutText: stdout });
    return {
      bootstrapOk: true,
      collected: counts?.collected ?? 0,
      passed: counts?.passed ?? 0,
      failed: counts?.failed ?? 0,
      reward,
      testShBeforeSha256,
      testShAfterSha256: sha256Hex(await readFile(testShPath)),
    };
  } catch {
    return {
      bootstrapOk: false,
      collected: 0,
      passed: 0,
      failed: 0,
      reward: null,
      testShBeforeSha256,
      testShAfterSha256: sha256Hex(await readFile(testShPath)),
    };
  } finally {
    await execFileAsync("docker", ["rm", "-f", containerName]).catch(() => {});
  }
}

/**
 * Creates a monotonic clock that caps long slot deadlines to `timeoutMs`
 * for the L1 forced-timeout detached-writer control.
 *
 * @param timeoutMs Maximum delay in milliseconds for forced-timeout timers.
 * @returns `MonotonicClock` compatible with `runSlot`.
 */
export function createForcedTimeoutClock(timeoutMs: number): MonotonicClock {
  return {
    nowNs: () => {
      return process.hrtime.bigint();
    },
    setTimer: (delayMs, cb) => {
      const capped = Math.max(0, Math.min(delayMs, timeoutMs));
      const handle = setTimeout(cb, capped);
      handle.unref();
      return {
        cancel: () => {
          clearTimeout(handle);
        },
      };
    },
  };
}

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

/**
 * Checks whether a forced-timeout control row has acceptable validity: either
 * fully valid, or invalid solely due to `accounting_incomplete` from the
 * synthetic detached-writer control issuing 0 LLM requests.
 */
function _hasAcceptableControlValidity(
  row: Readonly<ForcedTimeoutControlRow>,
): boolean {
  if (row.valid) {
    return (row.invalidationReasons?.length ?? 0) === 0;
  }
  const onlyNoLlmAccounting =
    row.invalidationReasons !== undefined &&
    row.invalidationReasons.length === 1 &&
    row.invalidationReasons[0] === "accounting_incomplete";
  const zeroLlmRequests =
    row.execution.requests?.status === "observed" &&
    row.execution.requests.value === 0;
  const cleanPiSignal =
    row.execution.coverage === "partial" &&
    (row.execution.turns === undefined ||
      (row.execution.turns.status === "observed" &&
        row.execution.turns.value === 0)) &&
    (row.execution.counterSource === undefined ||
      row.execution.counterSource === "none");
  const timeoutTerminal =
    row.execution.terminalReason === undefined ||
    row.execution.terminalReason === "supervisor_timeout" ||
    row.execution.terminalReason === "native_timeout";
  return (
    onlyNoLlmAccounting && zeroLlmRequests && cleanPiSignal && timeoutTerminal
  );
}

/**
 * Computes the post-stop late-write delta, returning `-1` when `beforeBytes <= 0`
 * (proving the detached writer never wrote) or when bytes shrank/failed to read.
 *
 * @param beforeBytes Measured byte length right after stop confirmation.
 * @param afterBytes Measured byte length after the post-stop settle window.
 * @returns Non-negative late-write byte delta, or `-1` on invalid probe.
 */
export function computeLateWriteDelta(
  beforeBytes: number,
  afterBytes: number,
): number {
  if (beforeBytes <= 0 || afterBytes < beforeBytes) {
    return -1;
  }
  return afterBytes - beforeBytes;
}

/**
 * Classifies the L1 forced-timeout detached-writer Harbor control outcome,
 * requiring real timeout, positive initial writes (`beforeBytes > 0`), zero
 * late writes, complete grade, `!timedPass`, and either `valid === true` or
 * the expected 0-LLM-request `accounting_incomplete` state for the control.
 *
 * @param input Attempt outcome, post-stop late-write delta, and optional `beforeBytes`.
 * @returns `{ ok: true }` only when all invariants hold.
 */
export function classifyForcedTimeoutControl(
  input: Readonly<{
    row: Readonly<ForcedTimeoutControlRow>;
    lateWrites: number;
    beforeBytes?: number;
  }>,
): L1ControlVerdict {
  const timedOut =
    input.row.execution.supervisorTimeout === true ||
    input.row.execution.nativeTimeout === true;
  const wroteBeforeStop =
    input.beforeBytes === undefined || input.beforeBytes > 0;
  if (
    !timedOut ||
    !_hasAcceptableControlValidity(input.row) ||
    !wroteBeforeStop ||
    input.lateWrites !== 0 ||
    !input.row.grade.complete ||
    input.row.grade.timedPass
  ) {
    return { ok: false, reason: "staging_failed" };
  }
  return { ok: true };
}

/** Measures byte length of `LATE_WRITE_FILE` inside `containerId`. */
async function _readLateWriteBytes(containerId: string): Promise<number> {
  const { stdout } = await execFileAsync("docker", [
    "exec",
    "-u",
    "10001:10001",
    containerId,
    "sh",
    "-c",
    `wc -c < "${LATE_WRITE_FILE}" 2>/dev/null || echo 0`,
  ]);
  const parsed = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : -1;
}

/** Wraps Docker driver to launch a real detached writer and check late writes. */
function _createDetachedWriterControlDriver(
  baseDriver: Readonly<SupervisorDockerDriver>,
  probe: { beforeBytes: number; lateWrites: number },
): SupervisorDockerDriver {
  return {
    ...baseDriver,
    execInWorkerCgroup: (execOpts) => {
      return baseDriver.execInWorkerCgroup({
        ...execOpts,
        argv: ["/bin/sh", "-c", DETACHED_WRITER_CMD],
      });
    },
    killWorkerCgroup: async (containerId, cgroupName, timeoutMs) => {
      const result = await baseDriver.killWorkerCgroup(
        containerId,
        cgroupName,
        timeoutMs,
      );
      if (!result.confirmed) {
        return result;
      }
      const beforeBytes = await _readLateWriteBytes(containerId);
      await new Promise<void>((resolveWait) => {
        setTimeout(resolveWait, LATE_WRITE_PROBE_MS);
      });
      const afterBytes = await _readLateWriteBytes(containerId);
      probe.beforeBytes = beforeBytes;
      probe.lateWrites = computeLateWriteDelta(beforeBytes, afterBytes);
      await execFileAsync("docker", [
        "exec",
        "-u",
        "10001:10001",
        containerId,
        "rm",
        "-f",
        LATE_WRITE_FILE,
      ]).catch(() => {});
      return result;
    },
  };
}

/**
 * Extracts a verified workspace archive into a fresh `workspace` directory
 * under `workRoot` and enforces `0o755` permissions on the root directory so
 * unprivileged container UIDs can traverse `/opt/m2/workspace:ro`.
 *
 * @param options Host `workRoot` and verified archive path.
 * @returns Path to the extracted `workspace` directory.
 */
export async function extractVerifiedWorkspaceArchive(
  options: Readonly<{ workRoot: string; archivePath: string }>,
): Promise<string> {
  const destDir = join(options.workRoot, "workspace");
  await mkdir(destDir, { mode: 0o755 });
  await execFileAsync("tar", ["-xzf", options.archivePath, "-C", destDir]);
  await chmod(destDir, 0o755);
  return destDir;
}

/** Resolves the pinned outer task image ID for `taskId` from `manifest.tasks`. */
function _resolvePinnedOuterTaskImageId(
  manifest: Readonly<StageManifest>,
  taskId: string,
): string {
  const parsedId = z.enum(OUTER_TASK_IDS).parse(taskId);
  return manifest.tasks[parsedId].image.imageId;
}

/** Prepares offline Harbor `uvCacheDir` from explicit override or staged tar. */
async function _prepareOfflineHarborUvCache(
  workRoot: string,
  inputsDir: string,
  manifest: Readonly<StageManifest>,
  overrideDir?: string,
): Promise<string> {
  if (overrideDir !== undefined) {
    return overrideDir;
  }
  const cacheDir = join(workRoot, "harbor-uv-cache");
  await mkdir(cacheDir, { mode: 0o700 });
  const archivePath = join(
    inputsDir,
    ...manifest.uvTools.harbor.file.split("/"),
  );
  await execFileAsync("tar", ["-xf", archivePath, "-C", cacheDir]);
  return cacheDir;
}

/** Resolves the first scheduled outer slot for L1 forced-timeout verification. */
async function _firstScheduledOuterSlot(repoRoot: string) {
  const baseline = await verifyBaseline(repoRoot);
  return buildSchedule(baseline.commonId, { root: repoRoot }).find((item) => {
    return item.tier === "outer";
  });
}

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

/**
 * Builds the `RunOuterOptions` used by the L1 forced-timeout detached-writer
 * Harbor control, forwarding optional host tool overrides (`toolPath`,
 * `dockerHost`, `dockerComposePluginPath`, and `uvPythonInstallDir`).
 *
 * @param options Slot, staged paths, manifest, probe, and optional host overrides.
 * @returns `RunOuterOptions` ready for `runOuter`.
 */
export function buildForcedTimeoutOuterOptions(
  options: Readonly<BuildForcedTimeoutOuterOptionsInput>,
): RunOuterOptions {
  return {
    slot: options.slot,
    taskDir: join(options.inputsDir, "tasks", options.slot.task),
    jobs: options.jobsDir,
    repoRoot: options.repoRoot,
    uvCacheDir: options.uvCacheDir,
    uvPythonInstallDir: options.uvPythonInstallDir,
    toolPath: options.toolPath,
    dockerHost: options.dockerHost,
    dockerComposePluginPath: options.dockerComposePluginPath,
    taskImage: _resolvePinnedOuterTaskImageId(
      options.manifest,
      options.slot.task,
    ),
    supervisorImage: options.manifest.runtime.supervisorImage.imageId,
    stagedRuntime: options.stagedRuntime,
    stagedNode: join(options.inputsDir, "runtime", "bin"),
    verifierReplayBundleDir: join(options.inputsDir, "verifier"),
    slotOptions: {
      clock: createForcedTimeoutClock(FORCED_TIMEOUT_CONTROL_MS),
      driver: _createDetachedWriterControlDriver(
        createDockerDriver(),
        options.probe,
      ),
      upstream: options.upstream,
    },
  };
}

type RunForcedTimeoutInnerOptions = {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  workRoot: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  probe: { beforeBytes: number; lateWrites: number };
};

/** Stages jobs dir, offline uv cache, and workspace for timeout trial. */
async function _stageForcedTimeoutWorkDir(
  options: Readonly<RunForcedTimeoutInnerOptions>,
): Promise<{ jobsDir: string; uvCacheDir: string; stagedRuntime: string }> {
  const jobsDir = join(options.workRoot, "jobs");
  const archivePath = join(
    options.inputsDir,
    ...options.manifest.runtime.workspaceArchivePath.split("/"),
  );
  const [, uvCacheDir, stagedRuntime] = await Promise.all([
    mkdir(jobsDir, { mode: 0o700 }),
    _prepareOfflineHarborUvCache(
      options.workRoot,
      options.inputsDir,
      options.manifest,
      options.uvCacheDir,
    ),
    extractVerifiedWorkspaceArchive({
      workRoot: options.workRoot,
      archivePath,
    }),
  ]);
  return { jobsDir, uvCacheDir, stagedRuntime };
}

/** Executes the short-deadline detached-writer trial inside `workRoot`. */
async function _execForcedTimeoutControlTrial(
  options: Readonly<RunForcedTimeoutInnerOptions>,
): Promise<L1ControlVerdict> {
  const outerSlot = await _firstScheduledOuterSlot(options.repoRoot);
  if (outerSlot === undefined) {
    return { ok: false, reason: "staging_failed" };
  }
  const staged = await _stageForcedTimeoutWorkDir(options);
  const row = await runOuter(
    buildForcedTimeoutOuterOptions({
      slot: outerSlot,
      inputsDir: options.inputsDir,
      jobsDir: staged.jobsDir,
      repoRoot: options.repoRoot,
      uvCacheDir: staged.uvCacheDir,
      stagedRuntime: staged.stagedRuntime,
      manifest: options.manifest,
      probe: options.probe,
      upstream: options.upstream,
      toolPath: options.toolPath,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
      uvPythonInstallDir: options.uvPythonInstallDir,
    }),
  );
  return classifyForcedTimeoutControl({
    row,
    lateWrites: options.probe.lateWrites,
    beforeBytes: options.probe.beforeBytes,
  });
}

/** Runs the forced-timeout detached-writer Harbor control through real Harbor. */
async function _runDefaultForcedTimeoutControl(options: {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
}): Promise<L1ControlVerdict> {
  const workRoot = await createDockerMountTempDir("magpie-l1-timeout-");
  const probe = { beforeBytes: 0, lateWrites: -1 };
  try {
    return await _execForcedTimeoutControlTrial({
      ...options,
      workRoot,
      probe,
    });
  } catch {
    return { ok: false, reason: "staging_failed" };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

type VerifyStagedImageOptions = {
  inputsDir: string;
  pinned: Readonly<z.infer<typeof PINNED_IMAGE_SCHEMA>>;
  expectedPlatform: string;
  inspector: Readonly<DockerStageInspector>;
  label: string;
};

/** Verifies one staged Docker image matches pinned ID, digest, platform, layers, archive. */
async function _verifyStagedImage(
  options: Readonly<VerifyStagedImageOptions>,
): Promise<void> {
  await _verifyPinnedFile(
    options.inputsDir,
    options.pinned.archivePath,
    options.pinned.archiveSha256,
    `${options.label} archive`,
  );
  const actual = await options.inspector.inspectImage(options.pinned.imageId);
  if (actual.platform !== options.expectedPlatform) {
    throw new Error(
      `${options.label} platform mismatch: expected ${options.expectedPlatform}, got ${actual.platform}.`,
    );
  }
  if (
    actual.imageId !== options.pinned.imageId ||
    actual.digest !== options.pinned.platformDigest
  ) {
    throw new Error(`${options.label} image is stale or digest mismatched.`);
  }
  const sameLayers =
    actual.layers.length === options.pinned.layers.length &&
    actual.layers.every((layer, index) => {
      return layer === options.pinned.layers[index];
    });
  if (!sameLayers) {
    throw new Error(`${options.label} transitive image layers drifted.`);
  }
}

/** Collects optional pinned shared libraries alongside Linux node binary. */
function _collectRuntimeSharedLibFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  return (manifest.runtime.nodeSharedLibs ?? []).map((entry) => {
    return [
      entry.file,
      entry.sha256,
      `runtime shared lib ${entry.file}`,
    ] as const;
  });
}

/** Collects optional per-codename apt curl and Packages index pins. */
function _collectAptByCodenameFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  const byCodename = manifest.verifierDeps.aptReposByCodename;
  if (byCodename === undefined) {
    return [];
  }
  return Object.entries(byCodename).flatMap(([codename, repo]) => {
    return [
      [repo.aptCurl.file, repo.aptCurl.sha256, `apt curl (${codename})`],
      [
        repo.aptPackagesIndex.file,
        repo.aptPackagesIndex.sha256,
        `apt Packages index (${codename})`,
      ],
    ] as const;
  });
}

/** Collects pinned file checksum tuples for uv tools and verifier deps. */
function _collectPinnedDepFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  return [
    [manifest.uvTools.smevals.file, manifest.uvTools.smevals.sha256, "smevals"],
    [manifest.uvTools.harbor.file, manifest.uvTools.harbor.sha256, "harbor"],
    [
      manifest.verifierDeps.aptCurl.file,
      manifest.verifierDeps.aptCurl.sha256,
      "apt curl",
    ],
    [
      manifest.verifierDeps.aptPackagesIndex.file,
      manifest.verifierDeps.aptPackagesIndex.sha256,
      "apt Packages index",
    ],
    ..._collectRuntimeSharedLibFiles(manifest),
    ..._collectAptByCodenameFiles(manifest),
    [
      manifest.verifierDeps.uvInstaller.file,
      manifest.verifierDeps.uvInstaller.sha256,
      "uv installer",
    ],
    [
      manifest.verifierDeps.uvDistribution.file,
      manifest.verifierDeps.uvDistribution.sha256,
      "uv distribution",
    ],
    [
      manifest.verifierDeps.pythonArchive.file,
      manifest.verifierDeps.pythonArchive.sha256,
      "Python 3.13",
    ],
    ...REQUIRED_VERIFIER_WHEELS.map((wheel) => {
      const entry = manifest.verifierDeps.wheels[wheel.name];
      return [entry.file, entry.sha256, `wheel ${wheel.name}`] as const;
    }),
  ];
}

/** Maps a `verifier/...` staged relative path to its in-container replay path. */
function _expectedReplayContainerPath(
  stagedRelPath: string,
  label: string,
): string {
  if (
    !stagedRelPath.startsWith("verifier/") ||
    stagedRelPath.includes("\\") ||
    stagedRelPath.split("/").includes("..")
  ) {
    throw new Error(`Invalid verifier asset path for ${label}.`);
  }
  return `${REPLAY_CONTAINER_ROOT}/${stagedRelPath.slice("verifier/".length)}`;
}

/** Builds the exact expected URL map for `$INPUTS/verifier/replay-manifest.json`. */
function _buildExpectedReplayUrls(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, { path: string; sha256: string }]> {
  const { uvInstaller, uvDistribution } = manifest.verifierDeps;
  return [
    [
      uvInstaller.url,
      {
        path: _expectedReplayContainerPath(uvInstaller.file, "uvInstaller"),
        sha256: uvInstaller.sha256,
      },
    ],
    [
      uvDistribution.url,
      {
        path: _expectedReplayContainerPath(
          uvDistribution.file,
          "uvDistribution",
        ),
        sha256: uvDistribution.sha256,
      },
    ],
  ];
}

/** Verifies `$INPUTS/verifier/replay-manifest.json` against pinned uv URLs and hashes. */
async function _verifyReplayManifest(
  inputsDir: string,
  manifest: Readonly<StageManifest>,
): Promise<void> {
  const replayPath = join(inputsDir, "verifier", "replay-manifest.json");
  const bytes = await _readRegularNoFollow(
    replayPath,
    "verifier/replay-manifest.json",
  );
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bytes.toString("utf8"));
  } catch (error: unknown) {
    throw new Error("verifier/replay-manifest.json is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = REPLAY_MANIFEST_SCHEMA.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(
      "verifier/replay-manifest.json failed strict schema validation.",
    );
  }
  const expectedEntries = _buildExpectedReplayUrls(manifest);
  const actualUrls = Object.keys(parsed.data.urls);
  const allMatch =
    actualUrls.length === expectedEntries.length &&
    expectedEntries.every(([url, expected]) => {
      const actual = parsed.data.urls[url];
      return (
        actual !== undefined &&
        actual.path === expected.path &&
        actual.sha256 === expected.sha256
      );
    });
  if (!allMatch) {
    throw new Error(
      "verifier/replay-manifest.json does not match staged uvInstaller/uvDistribution pins.",
    );
  }
}

/** Verifies all staged runtime, uv tool caches, and offline verifier wheels. */
async function _verifyStagedDependencies(
  inputsDir: string,
  manifest: Readonly<StageManifest>,
  inspector: Readonly<DockerStageInspector>,
): Promise<void> {
  await Promise.all([
    _verifyPinnedFile(
      inputsDir,
      manifest.runtime.nodeBinaryPath,
      manifest.runtime.nodeBinarySha256,
      "Linux node binary",
    ),
    _verifyPinnedFile(
      inputsDir,
      manifest.runtime.workspaceArchivePath,
      manifest.runtime.workspaceArchiveSha256,
      "Linux workspace archive",
    ),
    _verifyReplayManifest(inputsDir, manifest),
  ]);
  const depFiles = _collectPinnedDepFiles(manifest);
  await Promise.all(
    depFiles.map(([file, hash, label]) => {
      return _verifyPinnedFile(inputsDir, file, hash, label);
    }),
  );
  await Promise.all([
    _verifyStagedImage({
      inputsDir,
      pinned: manifest.runtime.innerImage,
      expectedPlatform: manifest.platform,
      inspector,
      label: "inner image",
    }),
    _verifyStagedImage({
      inputsDir,
      pinned: manifest.runtime.supervisorImage,
      expectedPlatform: manifest.platform,
      inspector,
      label: "supervisor image",
    }),
  ]);
}

type VerifyStagedOuterTasksOptions = {
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  inspector: Readonly<DockerStageInspector>;
  taskVerifier: StagedTaskVerifier;
  controlRunner: VerifierControlRunner;
};

/** Verifies exact 3-task directory allowlist inside `$inputs/tasks`. */
async function _assertExactTaskDirs(tasksDir: string): Promise<void> {
  const dirents = await readdir(tasksDir, { withFileTypes: true });
  const present = dirents
    .filter((entry) => {
      return !entry.name.startsWith(".");
    })
    .map((entry) => {
      return entry.name;
    })
    .sort();
  const expectedNames = [...OUTER_TASK_IDS].sort();
  const matches =
    present.length === expectedNames.length &&
    present.every((name, index) => {
      return name === expectedNames[index];
    });
  if (!matches) {
    throw new Error(
      `Staged tasks directory must contain exactly [${expectedNames.join(", ")}], found [${present.join(", ")}].`,
    );
  }
}

type VerifyTaskControlsOptions = {
  taskId: (typeof OUTER_TASK_IDS)[number];
  taskDir: string;
  imageId: string;
  expectedTestShSha256: string;
  controlRunner: VerifierControlRunner;
};

/** Runs offline negative and positive controls for one staged outer task. */
async function _verifyTaskControls(
  options: Readonly<VerifyTaskControlsOptions>,
): Promise<void> {
  const modes = ["negative", "positive"] as const;
  await Promise.all(
    modes.map(async (mode) => {
      const outcome = await options.controlRunner({
        taskId: options.taskId,
        taskDir: options.taskDir,
        imageId: options.imageId,
        mode,
      });
      const verdict = classifyVerifierControl({
        ...outcome,
        mode,
        expectedTestShSha256: options.expectedTestShSha256,
      });
      if (!verdict.ok) {
        throw new Error(
          `Offline ${mode} verifier control failed for ${options.taskId} (${verdict.reason}).`,
        );
      }
    }),
  );
}

/** Verifies one allowlisted outer task directory, image, and offline controls. */
async function _verifyOneOuterTask(
  options: Readonly<VerifyStagedOuterTasksOptions>,
  allowlisted: Readonly<(typeof OUTER_TASKS)[number]>,
): Promise<void> {
  const pinned = options.manifest.tasks[allowlisted.id];
  if (pinned.harborDigest !== allowlisted.digest) {
    throw new Error(
      `Manifest digest for ${allowlisted.id} does not match tasks.v1.json.`,
    );
  }
  const taskDir = join(options.inputsDir, "tasks", allowlisted.id);
  const actual = await options.taskVerifier(taskDir, allowlisted.id);
  const hashesMatch =
    actual.harborDigest === allowlisted.digest &&
    actual.instructionSha256 === pinned.instructionSha256 &&
    actual.environmentTreeSha256 === pinned.environmentTreeSha256 &&
    actual.testsTreeSha256 === pinned.testsTreeSha256 &&
    actual.testShSha256 === pinned.testShSha256;
  if (!hashesMatch) {
    throw new Error(
      `Staged outer task ${allowlisted.id} hash verification failed.`,
    );
  }
  await _verifyStagedImage({
    inputsDir: options.inputsDir,
    pinned: pinned.image,
    expectedPlatform: options.manifest.platform,
    inspector: options.inspector,
    label: `outer image ${allowlisted.id}`,
  });
  await _verifyTaskControls({
    taskId: allowlisted.id,
    taskDir,
    imageId: pinned.image.imageId,
    expectedTestShSha256: pinned.testShSha256,
    controlRunner: options.controlRunner,
  });
}

/** Verifies exact 3-task directory allowlist, digests, images, and controls. */
async function _verifyStagedOuterTasks(
  options: Readonly<VerifyStagedOuterTasksOptions>,
): Promise<void> {
  await _assertExactTaskDirs(join(options.inputsDir, "tasks"));
  await Promise.all(
    OUTER_TASKS.map((allowlisted) => {
      return _verifyOneOuterTask(options, allowlisted);
    }),
  );
}

type RunL1SuiteControlsOptions = {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  getOfflineUvEnv: () => Promise<Record<string, string>>;
  overrides?: Partial<StageL1SuiteControls>;
};

/** Builds the forced-timeout L1 control callback with forwarded host options. */
function _createForcedTimeoutSuiteCheck(
  options: Readonly<RunL1SuiteControlsOptions>,
): () => Promise<L1ControlVerdict> {
  const override = options.overrides?.runForcedTimeoutControl;
  if (override !== undefined) {
    return () => {
      return override({
        toolPath: options.toolPath,
        dockerHost: options.dockerHost,
        dockerComposePluginPath: options.dockerComposePluginPath,
        uvPythonInstallDir: options.uvPythonInstallDir,
      });
    };
  }
  return () => {
    return _runDefaultForcedTimeoutControl({
      repoRoot: options.repoRoot,
      inputsDir: options.inputsDir,
      manifest: options.manifest,
      uvCacheDir: options.uvCacheDir,
      uvPythonInstallDir: options.uvPythonInstallDir,
      upstream: options.upstream,
      toolPath: options.toolPath,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
    });
  };
}

/** Builds the isolation, readability, env sterility, and denial L1 control. */
function _createIsolationAndEnvSuiteCheck(
  options: Readonly<RunL1SuiteControlsOptions>,
): () => Promise<L1ControlVerdict> {
  const override = options.overrides?.runIsolationAndEnvControls;
  if (override !== undefined) {
    return override;
  }
  return () => {
    return runLiveIsolationAndEnvControls({
      inputsDir: options.inputsDir,
      workspaceArchivePath: join(
        options.inputsDir,
        ...options.manifest.runtime.workspaceArchivePath.split("/"),
      ),
      innerImageId: options.manifest.runtime.innerImage.imageId,
      outerTaskImages: {
        "constraints-scheduling":
          options.manifest.tasks["constraints-scheduling"].image.imageId,
        "log-summary-date-ranges":
          options.manifest.tasks["log-summary-date-ranges"].image.imageId,
        "multi-source-data-merger":
          options.manifest.tasks["multi-source-data-merger"].image.imageId,
      },
      supervisorImageId: options.manifest.runtime.supervisorImage.imageId,
      repoRoot: options.repoRoot,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
    });
  };
}

/** Resolves the four required L1 suite control callbacks. */
function _resolveL1SuiteChecks(
  options: Readonly<RunL1SuiteControlsOptions>,
): ReadonlyArray<readonly [string, () => Promise<L1ControlVerdict>]> {
  const overrides = options.overrides;
  return [
    [
      "inner offline controls",
      overrides?.runInnerControls ??
        (() => {
          return _runDefaultInnerControls({
            repoRoot: options.repoRoot,
            inputsDir: options.inputsDir,
            imageDigest: options.manifest.runtime.innerImage.imageId,
          });
        }),
    ],
    [
      "Harbor adapter tests",
      overrides?.runHarborAdapterTests ??
        (() => {
          return _runDefaultHarborAdapterTests(
            options.repoRoot,
            options.getOfflineUvEnv,
          );
        }),
    ],
    [
      "isolation, readability, env sterility, and denial controls",
      _createIsolationAndEnvSuiteCheck(options),
    ],
    ["forced-timeout Harbor control", _createForcedTimeoutSuiteCheck(options)],
  ];
}

const MACOS_DOCKER_TMP_RE =
  /^\/(?:Users|home)\/[^/]+\/\.cache\/avandar-magpie-docker-tmp\/(.+)$/;
const PRIVATE_HOST_ROOT_RE = /^\/(?:Users|home|private\/(?:var|tmp))\//;

/** Expands a root with its macOS `/private` alias without synchronous I/O. */
function _expandPlatformRootAliases(root: string): string[] {
  const normalized = resolve(root);
  const aliases = [normalized];
  if (
    normalized === "/tmp" ||
    normalized.startsWith("/tmp/") ||
    normalized.startsWith("/var/")
  ) {
    aliases.push(`/private${normalized}`);
  } else if (
    normalized === "/private/tmp" ||
    normalized.startsWith("/private/tmp/") ||
    normalized.startsWith("/private/var/")
  ) {
    aliases.push(normalized.slice("/private".length));
  }
  return aliases;
}

/** Returns POSIX relative path when `target` is strictly inside `root`. */
function _relativeUnderRoot(root: string, target: string): string | undefined {
  const normalizedTarget = resolve(target);
  return _expandPlatformRootAliases(root)
    .map((candidate) => {
      const rel = relative(candidate, normalizedTarget);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        return undefined;
      }
      return rel.split(sep).join("/");
    })
    .find((rel): rel is string => {
      return rel !== undefined;
    });
}

/** Returns deduplicated real/env user home directories for relative formatting. */
function _resolveHomeRoots(explicitHome?: string): string[] {
  if (explicitHome !== undefined) {
    return [explicitHome];
  }
  const roots: string[] = [];
  try {
    const pwHome = userInfo().homedir;
    if (pwHome !== "") {
      roots.push(pwHome);
    }
  } catch {
    // Fall back to os.homedir() when passwd lookup is unavailable.
  }
  const envHome = homedir();
  if (envHome !== "" && !roots.includes(envHome)) {
    roots.push(envHome);
  }
  return roots;
}

/**
 * Formats a retained L1 recovery record location with a logical root plus
 * relative record path (such as `$DOCKER_TMP/<dir>/cleanup-recovery.json`) so
 * CLI redaction preserves recovery details without leaking host paths.
 *
 * @param recoveryDir Retained L1 profile recovery directory.
 * @param options Optional root overrides for testing.
 * @returns Logical-root relative path to the retained cleanup recovery record.
 */
export function formatL1RecoveryRecordLocation(
  recoveryDir: string,
  options: Readonly<{
    dockerTmpRoot?: string;
    osTmpDir?: string;
    homeDir?: string;
  }> = {},
): string {
  const recordPath = join(recoveryDir, L1_CLEANUP_RECOVERY_FILENAME);
  const relDockerTmp = _relativeUnderRoot(
    options.dockerTmpRoot ?? resolveDockerMountTempRoot(),
    recordPath,
  );
  if (relDockerTmp !== undefined) {
    return `$DOCKER_TMP/${relDockerTmp}`;
  }
  const normalizedPosix = resolve(recordPath).split(sep).join("/");
  const macosDockerTmp = MACOS_DOCKER_TMP_RE.exec(normalizedPosix);
  if (macosDockerTmp?.[1] !== undefined) {
    return `$DOCKER_TMP/${macosDockerTmp[1]}`;
  }
  const relTmp = _relativeUnderRoot(options.osTmpDir ?? tmpdir(), recordPath);
  if (relTmp !== undefined) {
    return `$TMPDIR/${relTmp}`;
  }
  const relHome = _resolveHomeRoots(options.homeDir)
    .map((homeRoot) => {
      return _relativeUnderRoot(homeRoot, recordPath);
    })
    .find((rel): rel is string => {
      return rel !== undefined;
    });
  if (relHome !== undefined) {
    return `~/${relHome}`;
  }
  if (PRIVATE_HOST_ROOT_RE.test(normalizedPosix)) {
    return `<redacted-root>/${normalizedPosix.split("/").slice(-3).join("/")}`;
  }
  return normalizedPosix;
}

/** Formats an L1 suite control failure message, exposing retained recovery info. */
function _formatL1SuiteFailureMessage(
  label: string,
  verdict: Readonly<Extract<L1ControlVerdict, { ok: false }>>,
): string {
  const cleanup = verdict.unconfirmedCleanup;
  if (cleanup === undefined) {
    return `L1 ${label} failed (${verdict.reason}).`;
  }
  const recoveryLocation = formatL1RecoveryRecordLocation(cleanup.recoveryDir);
  return `L1 ${label} failed (${verdict.reason}; retained Compose project ${cleanup.projectName}; recovery record: ${recoveryLocation}).`;
}

/** Runs all required L1 suite controls (inner, Harbor unittest, forced timeout). */
async function _runRequiredL1SuiteControls(
  options: Readonly<RunL1SuiteControlsOptions>,
): Promise<void> {
  const checks = _resolveL1SuiteChecks(options);
  await checks.reduce(async (previous, [label, runCheck]) => {
    await previous;
    const verdict = await runCheck();
    if (!verdict.ok) {
      throw new Error(_formatL1SuiteFailureMessage(label, verdict));
    }
  }, Promise.resolve());
}

/**
 * Parses `ollama --version` output, handling both single-line and two-line
 * `Warning: client version is X` formats, into validated server/client semvers.
 *
 * @param stdout Raw UTF-8 stdout from `ollama --version`.
 * @param apiServerVersion Optional server semver observed via `/api/version`.
 * @returns Validated `{ server, client }` semver pair.
 */
export function parseOllamaVersionOutput(
  stdout: string,
  apiServerVersion?: string,
): OllamaVersionObservation {
  const serverMatch =
    /ollama version is\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?)/i.exec(
      stdout,
    );
  const clientMatch =
    /client version is\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?)/i.exec(
      stdout,
    );
  const serverRaw = apiServerVersion ?? serverMatch?.[1];
  if (serverRaw === undefined) {
    throw new Error("Unable to parse local ollama server version.");
  }
  const server = z.string().regex(SEMVER_RE).parse(serverRaw);
  const clientRaw = clientMatch?.[1] ?? serverMatch?.[1] ?? server;
  const client = z.string().regex(SEMVER_RE).parse(clientRaw);
  return { server, client };
}

/** Observes actual local Ollama server and client semver versions. */
async function _observeOllamaVersions(
  options: Readonly<StageInputsOptions>,
): Promise<OllamaVersionObservation> {
  if (options.ollamaVersions !== undefined) {
    return {
      server: z.string().regex(SEMVER_RE).parse(options.ollamaVersions.server),
      client: z.string().regex(SEMVER_RE).parse(options.ollamaVersions.client),
    };
  }
  const pinned = await resolveLocalUpstream(
    options.upstream ?? DEFAULT_UPSTREAM_URL,
  );
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const res = await fetch(`http://${host}:${pinned.port}/api/version`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`Local Ollama /api/version returned HTTP ${res.status}.`);
  }
  const apiServer = parseOllamaApiVersionJson(await res.json());
  const { stdout } = await execFileAsync("ollama", ["--version"]);
  return parseOllamaVersionOutput(stdout, apiServer);
}

/** Computes clean input manifest hashes from the repository for `Campaign`. */
async function _hashRepoInputs(
  repoRoot: string,
): Promise<Campaign["cleanInputHashes"]> {
  const hashFile = async (rel: string): Promise<string> => {
    const full = join(repoRoot, ...rel.split("/"));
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

/** Resolves current Git revision (40-char hex) or falls back to validated arg. */
async function _resolveRevision(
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

type BuildStagedCampaignOptions = {
  repoRoot: string;
  manifest: Readonly<StageManifest>;
  hostInfo: Readonly<DockerHostInfo>;
  ollamaVersions: Readonly<OllamaVersionObservation>;
  runId?: string;
  revision?: string;
};

/** Builds the `versions` and `digests` blocks of `Campaign` from observed inputs. */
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
      model: EXPECTED_MODEL_DIGEST,
    },
  };
}

/** Constructs a strict `CAMPAIGN_SCHEMA`-validated record after L1 checks pass. */
async function _buildStagedCampaign(
  options: Readonly<BuildStagedCampaignOptions>,
): Promise<Campaign> {
  const [baseline, cleanInputHashes, sourceHashes, revision] =
    await Promise.all([
      verifyBaseline(options.repoRoot),
      _hashRepoInputs(options.repoRoot),
      computeCampaignSourceHashes(options.repoRoot),
      _resolveRevision(options.repoRoot, options.revision),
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
    gates: {
      L1: "passed",
      L2: "pending",
      L3: "pending",
      L4: "pending",
      L5: "pending",
    },
    logicalRoots: {
      inputs: "$INPUTS",
      scratch: "$SCRATCH",
      campaign: "$CAMPAIGN",
    },
  });
}

/** Loads `stage.v1.json` and rejects unresolved manifests before verification. */
async function _requireResolvedStageManifest(
  repoRoot: string,
  manifestPath?: string,
): Promise<StageManifest> {
  const target =
    manifestPath ??
    join(repoRoot, "evals", "magpie", "runtime", "stage.v1.json");
  const loaded = await loadStageManifest(target);
  if (loaded.status === "unresolved") {
    throw new Error(
      "Staging manifest has unresolved assets; run evals/magpie/runtime/prepare.sh and pin observed hashes before staging.",
    );
  }
  return loaded;
}

type VerifyStageAssetsOptions = {
  stageOptions: Readonly<StageInputsOptions>;
  repoRoot: string;
  canonicalInputs: string;
  manifest: Readonly<StageManifest>;
};

/** Verifies host Docker platform matches the pinned manifest with Compose. */
async function _verifyHostDockerPlatform(
  inspector: Readonly<DockerStageInspector>,
  expectedPlatform: string,
): Promise<DockerHostInfo> {
  const hostInfo = await inspector.getHostInfo();
  if (!hostInfo.composeAvailable || hostInfo.platform !== expectedPlatform) {
    throw new Error(
      `Host Docker platform mismatch: expected ${expectedPlatform} with Compose, got ${hostInfo.platform}.`,
    );
  }
  return hostInfo;
}

type LazyOfflineHarborEnvOptions = {
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  overrideUvCacheDir?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
};

/** Materializes one sterile offline Harbor uv env inside a temp root. */
async function _buildOfflineHarborEnvInRoot(
  stageTmpRoot: string,
  options: Readonly<LazyOfflineHarborEnvOptions>,
): Promise<Record<string, string>> {
  const emptyHome = join(stageTmpRoot, "home");
  await mkdir(emptyHome, { mode: 0o700 });
  const [uvCacheDir, uvPythonInstallDir] = await Promise.all([
    _prepareOfflineHarborUvCache(
      stageTmpRoot,
      options.inputsDir,
      options.manifest,
      options.overrideUvCacheDir,
    ),
    resolveUvPythonInstallDir(
      options.uvPythonInstallDir !== undefined
        ? { explicit: options.uvPythonInstallDir }
        : {},
    ),
  ]);
  return buildOfflineStageUvEnv({
    emptyHome,
    uvCacheDir,
    uvPythonInstallDir,
    path: options.toolPath,
  });
}

/** Creates a lazy cached offline `uv` env backed by staged Harbor tar. */
function _createLazyOfflineHarborEnv(
  options: Readonly<LazyOfflineHarborEnvOptions>,
): {
  getEnv: () => Promise<Record<string, string>>;
  cleanup: () => Promise<void>;
} {
  let stageTmpRoot: string | undefined;
  let envPromise: Promise<Record<string, string>> | undefined;
  return {
    getEnv: () => {
      if (envPromise !== undefined) {
        return envPromise;
      }
      envPromise = (async () => {
        stageTmpRoot = await realpath(
          await mkdtemp(join(tmpdir(), "magpie-stage-uv-")),
        );
        await chmod(stageTmpRoot, 0o700);
        return _buildOfflineHarborEnvInRoot(stageTmpRoot, options);
      })();
      return envPromise;
    },
    cleanup: async () => {
      if (stageTmpRoot !== undefined) {
        await rm(stageTmpRoot, { recursive: true, force: true });
      }
    },
  };
}

/** Runs outer task verification and required L1 suite controls under offline uv env. */
async function _verifyTasksAndL1Controls(
  options: Readonly<VerifyStageAssetsOptions>,
  inspector: Readonly<DockerStageInspector>,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): Promise<void> {
  const { stageOptions, repoRoot, canonicalInputs, manifest } = options;
  const controlRunner =
    stageOptions.controlRunner ??
    ((request: Readonly<VerifierControlRequest>) => {
      return _runDefaultOuterControl({
        repoRoot,
        inputsDir: canonicalInputs,
        request,
      });
    });
  await _verifyStagedOuterTasks({
    inputsDir: canonicalInputs,
    manifest,
    inspector,
    taskVerifier:
      stageOptions.taskVerifier ??
      _createDefaultTaskVerifier(repoRoot, getOfflineUvEnv),
    controlRunner,
  });
  await _runRequiredL1SuiteControls({
    repoRoot,
    inputsDir: canonicalInputs,
    manifest,
    uvCacheDir: stageOptions.uvCacheDir,
    uvPythonInstallDir: stageOptions.uvPythonInstallDir,
    upstream: stageOptions.upstream,
    toolPath: stageOptions.toolPath,
    dockerHost: stageOptions.dockerHost,
    dockerComposePluginPath: stageOptions.dockerComposePluginPath,
    getOfflineUvEnv,
    overrides: stageOptions.suiteControls,
  });
}

/** Verifies host Docker platform, dependencies, tasks, and L1 controls. */
async function _verifyAllStageAssetsAndControls(
  options: Readonly<VerifyStageAssetsOptions>,
): Promise<DockerHostInfo> {
  const { stageOptions, canonicalInputs, manifest } = options;
  const inspector =
    stageOptions.dockerInspector ?? _createDefaultDockerInspector();
  const hostInfo = await _verifyHostDockerPlatform(
    inspector,
    manifest.platform,
  );
  await _verifyStagedDependencies(canonicalInputs, manifest, inspector);
  const offlineHarbor = _createLazyOfflineHarborEnv({
    inputsDir: canonicalInputs,
    manifest,
    overrideUvCacheDir: stageOptions.uvCacheDir,
    uvPythonInstallDir: stageOptions.uvPythonInstallDir,
    toolPath: stageOptions.toolPath,
  });
  try {
    await _verifyTasksAndL1Controls(options, inspector, offlineHarbor.getEnv);
    return hostInfo;
  } finally {
    await offlineHarbor.cleanup();
  }
}

/** Extracts an errno code from an unknown filesystem error. */
function _stageErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Returns true iff `targetPath` exists (without following symlinks). */
async function _existsNoFollow(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error: unknown) {
    if (_stageErrorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Finds any existing campaign evidence file inside `canonicalOut`. */
async function _findOccupiedCampaignEntry(
  canonicalOut: string,
): Promise<string | undefined> {
  if (!(await _existsNoFollow(canonicalOut))) {
    return undefined;
  }
  const knownHits = await Promise.all(
    CAMPAIGN_OCCUPIED_FILES.map(async (name) => {
      return (await _existsNoFollow(join(canonicalOut, name)))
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

/** Finds any existing pair marker, staged cache, or scratch in sibling runtime. */
async function _findOccupiedRuntimeEntry(
  runtimeDir: string,
): Promise<string | undefined> {
  if (!(await _existsNoFollow(runtimeDir))) {
    return undefined;
  }
  const hits = await Promise.all(
    RUNTIME_OCCUPIED_NAMES.map(async (name) => {
      return (await _existsNoFollow(join(runtimeDir, name))) ? name : undefined;
    }),
  );
  const found = hits.find((name) => {
    return name !== undefined;
  });
  if (found !== undefined) {
    return found;
  }
  const scratchDir = join(runtimeDir, "scratch");
  if (await _existsNoFollow(scratchDir)) {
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
  const runtimeDir = resolveSiblingRuntimeDir(canonicalOut);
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
async function _reserveStageDestination(
  canonicalOut: string,
): Promise<{ release: () => Promise<void> }> {
  await assertUnoccupiedCampaignDestination(canonicalOut);
  const runtimeDir = resolveSiblingRuntimeDir(canonicalOut);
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
    if (_stageErrorCode(error) === "EEXIST") {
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
async function _persistStagedCampaign(options: {
  stageOptions: Readonly<StageInputsOptions>;
  canonicalInputs: string;
  canonicalOut: string;
  manifest: Readonly<StageManifest>;
  campaign: Readonly<Campaign>;
}): Promise<void> {
  const { stageOptions, canonicalInputs, canonicalOut, manifest, campaign } =
    options;
  await assertUnoccupiedCampaignDestination(canonicalOut);
  if (stageOptions.beforePersistCampaign !== undefined) {
    await stageOptions.beforePersistCampaign(campaign, {
      expectedArchiveSha256: {
        [manifest.runtime.workspaceArchivePath]:
          manifest.runtime.workspaceArchiveSha256,
        [manifest.uvTools.smevals.file]: manifest.uvTools.smevals.sha256,
        [manifest.uvTools.harbor.file]: manifest.uvTools.harbor.sha256,
      },
    });
  }
  await saveEvidence({
    out: stageOptions.out,
    inputs: canonicalInputs,
    kind: "campaign",
    value: campaign,
  });
}

/** Executes verified offline staging while the destination reservation is held. */
async function _executeReservedStage(options: {
  stageOptions: Readonly<StageInputsOptions>;
  repoRoot: string;
  canonicalInputs: string;
  canonicalOut: string;
}): Promise<Campaign> {
  const { stageOptions, repoRoot, canonicalInputs, canonicalOut } = options;
  loadOuterTasks(repoRoot);
  const manifest = await _requireResolvedStageManifest(
    repoRoot,
    stageOptions.manifestPath,
  );
  const hostInfo = await _verifyAllStageAssetsAndControls({
    stageOptions,
    repoRoot,
    canonicalInputs,
    manifest,
  });
  const ollamaVersions = await _observeOllamaVersions(stageOptions);
  const campaign = await _buildStagedCampaign({
    repoRoot,
    manifest,
    hostInfo,
    ollamaVersions,
    runId: stageOptions.runId,
    revision: stageOptions.revision,
  });
  await _persistStagedCampaign({
    stageOptions,
    canonicalInputs,
    canonicalOut,
    manifest,
    campaign,
  });
  return campaign;
}

/**
 * Verifies all offline staged runtime, image, wheel, Terminal-Bench 2.1 task
 * assets, and required L1 controls (inner, outer, Harbor adapter unittest,
 * isolation/readability/env/denial controls, forced-timeout detached-writer
 * control) without acquiring network assets. Rejects occupied campaign
 * destinations before any mutation; fails closed on unresolved pins or any
 * control failure; persists `campaign.json`.
 *
 * @param options Private `inputs` cache dir, private `out` campaign dir, optional overrides.
 * @returns Validated `Campaign` record with `gates.L1 === "passed"`.
 */
export async function stageInputs(
  options: Readonly<StageInputsOptions>,
): Promise<Campaign> {
  const repoRoot = await realpath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const { canonical: canonicalInputs } = await assertSafeEvidencePath(
    options.inputs,
    "stage inputs directory",
  );
  const { canonical: canonicalOut } = await assertSafeEvidencePath(
    options.out,
    "campaign destination",
  );
  const reservation = await _reserveStageDestination(canonicalOut);
  try {
    return await _executeReservedStage({
      stageOptions: options,
      repoRoot,
      canonicalInputs,
      canonicalOut,
    });
  } finally {
    await reservation.release();
  }
}
