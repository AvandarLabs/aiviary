import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { EVAL_CWD } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { sha256Hex, verifyBaseline } from "../baseline/baseline.ts";
import { createPinnedOllamaClient } from "../calibration/l2Controls.ts";
import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  GRADE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Execution,
  Grade,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import { hashDirectoryTree } from "../fixtures/fixtures.ts";
import type { Relay } from "../relay/relay.ts";
import {
  ARM_SCHEMA,
  loadOuterTasks,
  SCHEDULE_MODEL,
  SLOT_SCHEMA,
} from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  assertContainerIsolation,
  buildDefaultHostToolPath,
  createDockerDriver,
  linkDockerComposePlugin,
  resolveDockerComposePluginPath,
  resolveDockerHost,
  resolveUvPythonInstallDir,
  SUPERVISOR_UID_GID,
  verifyWorkerAppWritable,
  WORKER_CGROUP_NAME,
} from "../supervisor/docker.ts";
import {
  ensureModelResidency,
  runSlot,
  stopSlot,
} from "../supervisor/supervisor.ts";
import type {
  ModelResidencyResult,
  MonotonicClock,
  RunSlotOptions,
  RunSlotResult,
} from "../supervisor/supervisor.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const HARBOR_PIN = "harbor@0.30.0" as const;
const AGENT_IMPORT = "magpie_harbor:MagpieAgent" as const;
const DEFAULT_CAMPAIGN_ID = "run-outer00" as const;
const DEFAULT_CONFIG_ID = "0".repeat(64);
const CONTROL_SOCKET_ENV = "MAGPIE_OUTER_CONTROL_SOCKET" as const;
const CONTROL_TOKEN_ENV = "MAGPIE_OUTER_CONTROL_TOKEN" as const;
const INSTRUCTION_SHA_ENV = "MAGPIE_OUTER_INSTRUCTION_SHA256" as const;
const OUTER_SLOT_ID_ENV = "MAGPIE_OUTER_SLOT_ID" as const;
const OUTER_SLOT_LABEL_KEY = "dev.avandar.magpie.outer_slot" as const;
const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE =
  /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;
const CANARY_LINE_RE = /^(?:<!--.*canary.*-->|#.*canary.*)$/i;
const PYTEST_SESSION_START_RE = /^=+\s+test session starts\s+=+\r?$/gm;
const PYTEST_COLLECTED_LINE_RE =
  /^[ \t]*(?:collecting[^\r\n]*?[ \t]+)?collected[ \t]+([0-9]+)[ \t]+items?((?:[ \t]*\/[^\r\n]*)?)[ \t]*\r?$/gm;
const PYTEST_SUMMARY_LINE_RE =
  /^=+\s+(.+?)\s+in\s+[0-9.]+s(?:\s+\([^)]*\))?\s*=+\r?$/gm;
const MAX_CONTROL_MSG_BYTES = 1024 * 1024;
const DEFAULT_HARBOR_TIMEOUT_MS = 3_600_000;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Process invocation contract passed to native `uvx harbor` runners. */
export type OuterProcessInvocation = {
  command: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
};

/** Result of executing one native `uvx harbor` invocation. */
export type OuterProcessResult = {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  creatorsStopped?: boolean;
};

/** Optional bounded timing/probe overrides for `spawnHarborProcess`. */
export type SpawnHarborProcessOptions = {
  abortKillGraceMs?: number;
  groupExitTimeoutMs?: number;
  checkGroupAlive?: (pgid: number) => boolean;
};

/** Injectable native Harbor CLI runner (defaults to spawning `uvx`). */
export type OuterProcessRunner = (
  invocation: Readonly<OuterProcessInvocation>,
) => Promise<OuterProcessResult>;

/** Control message exchanged between `MagpieAgent` and the host supervisor. */
export type OuterControlClientRequest =
  | {
      op: "setup";
      token: string;
      arm: string;
      model: string;
      containerId: string;
    }
  | {
      op: "run";
      token: string;
      arm: string;
      model: string;
      containerId: string;
      instructionSha256: string;
      startNs: string;
    }
  | {
      op: "cancel";
      token: string;
      arm: string;
      model: string;
      containerId: string;
    };

/** Options for building validated `uvx --offline harbor@0.30.0 run` argv. */
export type BuildHarborRunArgvOptions = {
  taskDir: string;
  arm: Arm;
  jobConfig: string;
  jobName: string;
  jobsDir: string;
};

/** Options for building sterile Harbor tooling environment. */
export type BuildHarborToolEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  moduleRoot: string;
  controlSocket: string;
  controlToken: string;
  instructionSha256: string;
  taskImage?: string;
  supervisorImage?: string;
  stagedRuntime?: string;
  stagedNode?: string;
  relayPort?: number;
  relayToken?: string;
  outerSlotId?: string;
  path?: string;
  dockerHost?: string;
};

/** Context passed when confirming deletion of a Harbor Compose project. */
export type ConfirmOuterProjectDeletedContext = {
  slotToken: string;
  jobName: string;
  jobsDir: string;
  containerId?: string;
  dockerHost?: string;
  toolPath?: string;
  execDocker?: (argv: readonly string[]) => Promise<string>;
};

/** Metadata reported when registering outer Harbor teardown before spawn. */
export type OuterTeardownMetadata = {
  outerProjectToken: string;
  jobName: string;
};

/** Options for validating local `job.yaml` and `compose.yaml` before dispatch. */
export type VerifyOuterJobConfigOptions = {
  jobConfigPath: string;
  composePath: string;
};

/** Parsed verifier pytest / CTRF test collection counts. */
export type VerifierTestCounts = {
  collected: number;
  passed: number;
  failed: number;
  skipped?: number;
  other?: number;
};

/** Options accepted by `runOuter`. */
export type RunOuterOptions = {
  slot: Readonly<Slot>;
  taskDir: string;
  jobs: string;
  campaignId?: string;
  configId?: string;
  attemptGroup?: number;
  actualOrder?: number;
  repoRoot?: string;
  jobConfigPath?: string;
  composePath?: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  taskImage?: string;
  supervisorImage?: string;
  stagedRuntime?: string;
  stagedNode?: string;
  verifierReplayBundleDir?: string;
  slotOptions?: Partial<RunSlotOptions>;
  executeSlot?: (
    context: Readonly<{
      containerId: string;
      input: Buffer;
      startNs: bigint;
      deadlineNs?: bigint;
      signal?: AbortSignal;
    }>,
  ) => Promise<RunSlotResult>;
  cancelSlot?: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay?: (
    containerId: string,
    bundleDir: string,
  ) => Promise<void>;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
    metadata?: Readonly<OuterTeardownMetadata>,
  ) => void | Promise<void>;
  confirmOuterProjectDeleted?: (
    context: Readonly<ConfirmOuterProjectDeletedContext>,
  ) => Promise<void>;
  runProcess?: OuterProcessRunner;
};

const NO_GRADE_ERROR_POLICY_SCHEMA = z.strictObject({
  should_retry: z.literal(false),
  should_grade: z.literal(false),
  has_valid_reward: z.literal(false),
});

const OUTER_JOB_YAML_SCHEMA = z.strictObject({
  schema_version: z.literal(2),
  n_samples: z.literal(1),
  n_concurrent_trials: z.literal(1),
  timeout_multiplier: z.literal(1),
  retry: z.strictObject({
    max_retries: z.literal(0),
  }),
  override_error_policy: z.strictObject({
    MagpieStopUnconfirmedError: NO_GRADE_ERROR_POLICY_SCHEMA,
    MagpieDispatchError: NO_GRADE_ERROR_POLICY_SCHEMA,
    MagpieInstructionMismatchError: NO_GRADE_ERROR_POLICY_SCHEMA,
  }),
  environment: z.strictObject({
    type: z.literal("docker"),
    force_build: z.literal(false),
    extra_docker_compose: z.array(z.string().min(1)).length(1),
  }),
  verifier: z.strictObject({
    disable: z.literal(false),
    env: z.record(z.string(), z.string()).optional(),
  }),
});

const COMPOSE_VOLUME_SCHEMA = z.strictObject({
  type: z.enum(["bind", "volume"]),
  source: z.string().min(1),
  target: z.string().min(1),
  read_only: z.boolean().optional(),
});

const LOGGING_SCHEMA = z.strictObject({
  driver: z.literal("local"),
  options: z.record(z.string(), z.string()),
});

const COMPOSE_LABELS_SCHEMA = z.record(z.string(), z.string()).optional();

const OUTER_COMPOSE_SCHEMA = z.strictObject({
  services: z.strictObject({
    main: z.strictObject({
      image: z.string().min(1),
      pull_policy: z.literal("never"),
      network_mode: z.literal("none"),
      working_dir: z.literal(EVAL_CWD),
      privileged: z.literal(false),
      security_opt: z.array(z.string()).min(1),
      labels: COMPOSE_LABELS_SCHEMA,
      logging: LOGGING_SCHEMA,
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_SCHEMA).min(1),
      tmpfs: z.array(z.string()).min(1),
    }),
    loopback: z.strictObject({
      image: z.string().min(1),
      pull_policy: z.literal("never"),
      network_mode: z.literal("service:main"),
      user: z.literal(SUPERVISOR_UID_GID),
      read_only: z.literal(true),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      labels: COMPOSE_LABELS_SCHEMA,
      logging: LOGGING_SCHEMA,
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_SCHEMA).min(1),
      command: z.array(z.string().min(1)).min(1),
    }),
    forwarder: z.strictObject({
      image: z.string().min(1),
      pull_policy: z.literal("never"),
      user: z.literal(SUPERVISOR_UID_GID),
      read_only: z.literal(true),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      extra_hosts: z.array(z.string().min(1)).min(1),
      labels: COMPOSE_LABELS_SCHEMA,
      logging: LOGGING_SCHEMA,
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_SCHEMA).min(1),
      command: z.array(z.string().min(1)).min(1),
    }),
  }),
  volumes: z.strictObject({
    slot_relay: z.strictObject({
      driver: z.literal("local"),
      labels: COMPOSE_LABELS_SCHEMA,
    }),
  }),
});

const CONTROL_MSG_SCHEMA = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("setup"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
  }),
  z.strictObject({
    op: z.literal("run"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
    instructionSha256: z.string().regex(SHA256_RE),
    startNs: z.string().regex(/^[0-9]+$/),
  }),
  z.strictObject({
    op: z.literal("cancel"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
  }),
]);

/** Validates an ISO-8601 timestamp string with timezone offset and real calendar date. */
function _isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number.parseInt(match[1] ?? "0", 10);
  const month = Number.parseInt(match[2] ?? "0", 10);
  const day = Number.parseInt(match[3] ?? "0", 10);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

const TRIAL_RESULT_SCHEMA = z.looseObject({
  id: z.string().min(1),
  task_name: z.string().min(1),
  trial_name: z.string().min(1),
  finished_at: z.string().refine(_isValidIsoTimestamp),
  config: z.looseObject({
    agent: z.looseObject({
      model_name: z.string().nullable().optional(),
      kwargs: z
        .looseObject({
          arm: z.string().optional(),
        })
        .optional(),
    }),
  }),
  agent_info: z.looseObject({
    name: z.string().min(1),
  }),
  agent_result: z
    .looseObject({
      metadata: z
        .looseObject({
          arm: z.string().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  verifier_result: z
    .looseObject({
      rewards: z.record(z.string(), z.number().finite()).nullable().optional(),
    })
    .nullable(),
  exception_info: z
    .looseObject({
      exception_type: z.string().min(1),
    })
    .nullable(),
});

const CTRF_SCHEMA = z.looseObject({
  results: z.looseObject({
    summary: z.looseObject({
      tests: z.number().int().min(0),
      passed: z.number().int().min(0),
      failed: z.number().int().min(0),
      skipped: z.number().int().min(0).optional(),
      pending: z.number().int().min(0).optional(),
      other: z.number().int().min(0).optional(),
      errors: z.number().int().min(0).optional(),
    }),
  }),
});

type TrialResultRecord = z.infer<typeof TRIAL_RESULT_SCHEMA>;
type OuterComposeDoc = z.infer<typeof OUTER_COMPOSE_SCHEMA>;

/**
 * Mirrors Harbor 0.30.0 `harbor.models.task.task.strip_canary` by removing
 * leading canary comment lines and any immediately following blank lines.
 *
 * @param text Raw UTF-8 text read from `instruction.md`.
 * @returns Stripped instruction string matching Harbor's loader output.
 */
export function stripHarborCanary(text: string): string {
  const lines = text.split("\n");
  const afterCanary = lines.findIndex((line) => {
    return !CANARY_LINE_RE.test(line.trim());
  });
  if (afterCanary === -1) {
    return "";
  }
  const remaining = lines.slice(afterCanary);
  const firstNonBlank = remaining.findIndex((line) => {
    return line.trim() !== "";
  });
  return firstNonBlank === -1 ? "" : remaining.slice(firstNonBlank).join("\n");
}

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Returns true iff `targetPath` exists without following symlinks. */
async function _pathExistsNoFollow(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Asserts `dirPath` is an existing canonical non-symlink directory. */
async function _assertCanonicalDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain traversal segments.`);
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed a symlink.`);
  }
  return canonical;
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

/** Reads an optional regular file, returning `undefined` on ENOENT. */
async function _readOptionalUtf8(
  filePath: string,
  label: string,
): Promise<string | undefined> {
  try {
    return (await _readRegularNoFollow(filePath, label)).toString("utf8");
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Returns true iff `opts` enables `no-new-privileges`. */
function _hasNoNewPrivileges(opts: readonly string[]): boolean {
  return opts.some((opt) => {
    return opt === "no-new-privileges:true" || opt === "no-new-privileges";
  });
}

/** Returns true iff `volumes` mounts the in-VM `slot_relay` volume at `/run/m2/relay`. */
function _hasSlotRelayVolume(
  volumes: ReadonlyArray<z.infer<typeof COMPOSE_VOLUME_SCHEMA>>,
): boolean {
  return volumes.some((vol) => {
    return (
      vol.type === "volume" &&
      vol.source === "slot_relay" &&
      vol.target === "/run/m2/relay"
    );
  });
}

/** Compares two secret tokens in constant time. */
function _tokensEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  return (
    actualBuf.byteLength === expectedBuf.byteLength &&
    timingSafeEqual(actualBuf, expectedBuf)
  );
}

/** Validates isolation invariants on `main`, `loopback`, and `forwarder`. */
function _assertSafeOuterCompose(doc: Readonly<OuterComposeDoc>): void {
  const { main, loopback, forwarder } = doc.services;
  const wsMount = main.volumes.find((vol) => {
    return vol.target === "/opt/m2/workspace";
  });
  const binMount = main.volumes.find((vol) => {
    return vol.target === "/opt/m2/bin";
  });
  const mainHasSlotRelay = main.volumes.some((vol) => {
    return vol.source === "slot_relay" || vol.target === "/run/m2/relay";
  });
  const homeTmpfs = main.tmpfs.find((entry) => {
    return entry.startsWith("/run/m2/home:");
  });
  const mainOk =
    wsMount?.read_only === true &&
    binMount?.read_only === true &&
    !mainHasSlotRelay &&
    homeTmpfs !== undefined &&
    homeTmpfs.includes("uid=10001") &&
    main.environment.HOME !== "/nonexistent" &&
    main.environment.MAGPIE_RELAY_TOKEN === undefined &&
    _hasNoNewPrivileges(main.security_opt);
  const loopbackOk =
    loopback.cap_drop.includes("ALL") &&
    _hasNoNewPrivileges(loopback.security_opt) &&
    loopback.environment.MAGPIE_RELAY_TOKEN === undefined &&
    _hasSlotRelayVolume(loopback.volumes) &&
    loopback.command.includes("--socket") &&
    loopback.command.includes("--port");
  const forwarderOk =
    forwarder.cap_drop.includes("ALL") &&
    _hasNoNewPrivileges(forwarder.security_opt) &&
    forwarder.extra_hosts.includes("host.docker.internal:host-gateway") &&
    forwarder.environment.MAGPIE_RELAY_TOKEN !== undefined &&
    _hasSlotRelayVolume(forwarder.volumes) &&
    forwarder.command.includes("--upstream-url") &&
    forwarder.command.includes("--auth-token-env");
  if (!mainOk || !loopbackOk || !forwarderOk) {
    throw new Error("outer/compose.yaml violates container isolation rules.");
  }
}

/**
 * Verifies local Harbor `job.yaml` (schema_version 2, 1 sample, concurrency 1,
 * 0 retries, multiplier 1, no extra instructions, exact compose reference) and
 * `compose.yaml` (`main` offline + `forwarder` loopback relay sidecar).
 *
 * @param options Absolute paths to `job.yaml` and `compose.yaml`.
 */
export async function verifyOuterJobConfig(
  options: Readonly<VerifyOuterJobConfigOptions>,
): Promise<void> {
  const [jobBytes, composeBytes] = await Promise.all([
    _readRegularNoFollow(options.jobConfigPath, "outer job.yaml"),
    _readRegularNoFollow(options.composePath, "outer compose.yaml"),
  ]);
  const jobParsed = OUTER_JOB_YAML_SCHEMA.safeParse(
    parseYaml(jobBytes.toString("utf8")),
  );
  if (!jobParsed.success) {
    throw new Error("outer/job.yaml failed strict Harbor v2 schema checks.");
  }
  const composeRef = jobParsed.data.environment.extra_docker_compose[0] ?? "";
  const resolvedRef = resolve(dirname(options.jobConfigPath), composeRef);
  const [canonicalRef, canonicalCompose] = await Promise.all([
    realpath(resolvedRef).catch(() => {
      return "";
    }),
    realpath(options.composePath),
  ]);
  if (canonicalRef !== canonicalCompose) {
    throw new Error(
      "outer/job.yaml extra_docker_compose[0] must resolve to composePath.",
    );
  }
  const composeParsed = OUTER_COMPOSE_SCHEMA.safeParse(
    parseYaml(composeBytes.toString("utf8")),
  );
  if (!composeParsed.success) {
    throw new Error(
      "outer/compose.yaml failed strict isolation schema checks.",
    );
  }
  _assertSafeOuterCompose(composeParsed.data);
}

/**
 * Builds validated argv matching the pinned `uvx --offline harbor@0.30.0 run`
 * native command contract.
 *
 * @param options Task directory, arm, job config, slot job name, and jobs root.
 * @returns Direct argv array passed to `uvx`.
 */
export function buildHarborRunArgv(
  options: Readonly<BuildHarborRunArgvOptions>,
): string[] {
  return [
    "--offline",
    HARBOR_PIN,
    "run",
    "-p",
    options.taskDir,
    "-a",
    AGENT_IMPORT,
    "--ak",
    `arm=${options.arm}`,
    "-m",
    SCHEDULE_MODEL,
    "--env",
    "docker",
    "-k",
    "1",
    "-n",
    "1",
    "-r",
    "0",
    "--timeout-multiplier",
    "1",
    "--no-force-build",
    "--config",
    options.jobConfig,
    "--job-name",
    options.jobName,
    "-o",
    options.jobsDir,
    "-y",
  ];
}

/**
 * Builds a sterile offline Harbor tooling environment resolving ONLY the
 * staged module root (`PYTHONPATH`), offline uv caches, optional
 * `UV_PYTHON_INSTALL_DIR`, isolated empty HOME (with only the `docker-compose`
 * plugin symlinked when available, zero `config.json`, zero `DOCKER_CONFIG`),
 * controlled PATH, and host-only supervisor control channel.
 *
 * @param options Empty HOME, uv cache, staged module root, control channel.
 * @returns Clean environment record.
 */
export function buildHarborToolEnv(
  options: Readonly<BuildHarborToolEnvOptions>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.emptyHome,
    UV_OFFLINE: "1",
    UV_NO_CONFIG: "1",
    UV_PYTHON_DOWNLOADS: "never",
    UV_CACHE_DIR: options.uvCacheDir,
    PYTHONPATH: options.moduleRoot,
    PYTHONDONTWRITEBYTECODE: "1",
    PATH: options.path ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    [CONTROL_SOCKET_ENV]: options.controlSocket,
    [CONTROL_TOKEN_ENV]: options.controlToken,
    [INSTRUCTION_SHA_ENV]: options.instructionSha256,
  };
  const optionalPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["DOCKER_HOST", options.dockerHost],
    ["UV_PYTHON_INSTALL_DIR", options.uvPythonInstallDir],
    ["UV_TOOL_DIR", options.uvToolDir],
    ["MAGPIE_TASK_IMAGE", options.taskImage],
    ["MAGPIE_SUPERVISOR_IMAGE", options.supervisorImage],
    ["MAGPIE_STAGED_RUNTIME", options.stagedRuntime],
    ["MAGPIE_STAGED_NODE", options.stagedNode],
    [
      "MAGPIE_RELAY_PORT",
      options.relayPort === undefined ? undefined : String(options.relayPort),
    ],
    ["MAGPIE_RELAY_TOKEN", options.relayToken],
    [OUTER_SLOT_ID_ENV, options.outerSlotId],
  ];
  optionalPairs.forEach(([key, value]) => {
    if (value !== undefined) {
      env[key] = value;
    }
  });
  return env;
}

/** Builds a compact `VerifierTestCounts`, omitting zero optional categories. */
function _buildVerifierCounts(raw: {
  collected: number;
  passed: number;
  failed: number;
  skipped: number;
  other: number;
}): VerifierTestCounts {
  return {
    collected: raw.collected,
    passed: raw.passed,
    failed: raw.failed,
    ...(raw.skipped > 0 ? { skipped: raw.skipped } : {}),
    ...(raw.other > 0 ? { other: raw.other } : {}),
  };
}

/** Extracts an optional non-negative integer count for a pytest token. */
function _extractOptionalPytestCount(
  body: string,
  pattern: RegExp,
): number | undefined {
  const match = pattern.exec(body);
  return match === null ? undefined : Number.parseInt(match[1] ?? "0", 10);
}

/** Extracts a non-negative integer count for a pytest summary token, or 0. */
function _extractPytestCategoryCount(body: string, pattern: RegExp): number {
  return _extractOptionalPytestCount(body, pattern) ?? 0;
}

type PytestCollectionHeader = {
  collected: number;
  deselected?: number;
  selected?: number;
};

type LocatedPytestSession = {
  prefix: string;
  summary?: RegExpExecArray;
  hasPriorSession: boolean;
};

type PytestSessionParseResult = {
  counts?: VerifierTestCounts;
  expectedSelected?: number;
  hasPriorSession: boolean;
  conflict: boolean;
};

/** Returns true iff text preceding the final banner shows an earlier session. */
function _hasPriorPytestSessionMarker(beforeText: string): boolean {
  if (beforeText === "") {
    return false;
  }
  return (
    [...beforeText.matchAll(PYTEST_SUMMARY_LINE_RE)].length > 0 ||
    [...beforeText.matchAll(PYTEST_COLLECTED_LINE_RE)].length > 0
  );
}

/** Locates the final pytest session and notes whether an earlier session ran. */
function _locateFinalPytestSession(text: string): LocatedPytestSession {
  const banners = [...text.matchAll(PYTEST_SESSION_START_RE)];
  const lastBanner = banners.at(-1);
  const beforeBanner =
    lastBanner === undefined ? "" : text.slice(0, lastBanner.index ?? 0);
  const hasPriorBeforeBanner =
    banners.length > 1 || _hasPriorPytestSessionMarker(beforeBanner);
  const scope =
    lastBanner === undefined
      ? text
      : text.slice((lastBanner.index ?? 0) + lastBanner[0].length);
  const summaries = [...scope.matchAll(PYTEST_SUMMARY_LINE_RE)];
  const lastSummary = summaries.at(-1);
  if (lastSummary === undefined) {
    return { prefix: scope, hasPriorSession: hasPriorBeforeBanner };
  }
  const summaryStart = lastSummary.index ?? 0;
  const tail = scope.slice(summaryStart + lastSummary[0].length);
  if ([...tail.matchAll(PYTEST_COLLECTED_LINE_RE)].length > 0) {
    return { prefix: tail, hasPriorSession: true };
  }
  const prevSummary = summaries.length >= 2 ? summaries.at(-2) : undefined;
  const afterPrev =
    prevSummary === undefined
      ? 0
      : (prevSummary.index ?? 0) + prevSummary[0].length;
  return {
    prefix: scope.slice(afterPrev, summaryStart),
    summary: lastSummary,
    hasPriorSession: hasPriorBeforeBanner || prevSummary !== undefined,
  };
}

/** Parses the final explicit pytest `collected N items` header in a session. */
function _parsePytestCollectionHeader(sessionPrefix: string): {
  header?: PytestCollectionHeader;
  hasPriorCollection: boolean;
} {
  const matches = [...sessionPrefix.matchAll(PYTEST_COLLECTED_LINE_RE)];
  const match = matches.at(-1);
  if (match === undefined) {
    return { hasPriorCollection: false };
  }
  const suffix = match[2] ?? "";
  return {
    header: {
      collected: Number.parseInt(match[1] ?? "0", 10),
      deselected: _extractOptionalPytestCount(
        suffix,
        /\b([0-9]+)\s+deselected\b/i,
      ),
      selected: _extractOptionalPytestCount(suffix, /\b([0-9]+)\s+selected\b/i),
    },
    hasPriorCollection: matches.length > 1,
  };
}

/** Resolves `collected - deselected` and detects explicit collection conflicts. */
function _resolvePytestExpectedCount(
  header: Readonly<PytestCollectionHeader> | undefined,
  summaryDeselected: number | undefined,
): { expected?: number; conflict: boolean } {
  if (header === undefined) {
    return { conflict: false };
  }
  if (
    header.deselected !== undefined &&
    summaryDeselected !== undefined &&
    header.deselected !== summaryDeselected
  ) {
    return { conflict: true };
  }
  const deselected = summaryDeselected ?? header.deselected ?? 0;
  if (deselected > header.collected) {
    return { conflict: true };
  }
  const expected = header.collected - deselected;
  if (header.selected !== undefined && header.selected !== expected) {
    return { conflict: true };
  }
  return { expected, conflict: false };
}

/** Parses test outcome categories from one anchored pytest summary body. */
function _extractPytestSummaryCategories(body: string): {
  passed: number;
  failed: number;
  skipped: number;
  other: number;
  total: number;
} {
  const passed = _extractPytestCategoryCount(body, /\b([0-9]+)\s+passed\b/i);
  const failed =
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+failed\b/i) +
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+errors?\b/i);
  const skipped = _extractPytestCategoryCount(body, /\b([0-9]+)\s+skipped\b/i);
  const other =
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+xfailed\b/i) +
    _extractPytestCategoryCount(body, /\b([0-9]+)\s+xpassed\b/i);
  return {
    passed,
    failed,
    skipped,
    other,
    total: passed + failed + skipped + other,
  };
}

/** Builds a zero-test result for `no tests ran` or 0-selected sessions. */
function _zeroPytestSessionResult(
  hasPriorSession: boolean,
): PytestSessionParseResult {
  return {
    counts: { collected: 0, passed: 0, failed: 0 },
    expectedSelected: 0,
    hasPriorSession,
    conflict: false,
  };
}

/** Parses a final pytest session that ended without an anchored summary line. */
function _parseUnanchoredPytestSession(
  session: Readonly<LocatedPytestSession>,
): PytestSessionParseResult {
  const { header, hasPriorCollection } = _parsePytestCollectionHeader(
    session.prefix,
  );
  const hasPriorSession = session.hasPriorSession || hasPriorCollection;
  if (header !== undefined) {
    const resolved = _resolvePytestExpectedCount(header, undefined);
    if (resolved.conflict) {
      return { hasPriorSession, conflict: true };
    }
    if (resolved.expected === 0) {
      return _zeroPytestSessionResult(hasPriorSession);
    }
    return {
      expectedSelected: resolved.expected,
      hasPriorSession,
      conflict: false,
    };
  }
  if (/\bno tests ran\b/i.test(session.prefix)) {
    return _zeroPytestSessionResult(hasPriorSession);
  }
  return { hasPriorSession, conflict: false };
}

/** Parses counts and expected selection strictly from the final pytest session. */
function _parseFinalPytestSession(text: string): PytestSessionParseResult {
  const session = _locateFinalPytestSession(text);
  if (session.summary === undefined) {
    return _parseUnanchoredPytestSession(session);
  }
  const { header, hasPriorCollection } = _parsePytestCollectionHeader(
    session.prefix,
  );
  const hasPriorSession = session.hasPriorSession || hasPriorCollection;
  const body = session.summary[1] ?? "";
  const summaryDeselected = _extractOptionalPytestCount(
    body,
    /\b([0-9]+)\s+deselected\b/i,
  );
  const resolved = _resolvePytestExpectedCount(header, summaryDeselected);
  if (resolved.conflict) {
    return { hasPriorSession, conflict: true };
  }
  if (/\bno tests ran\b/i.test(body)) {
    return resolved.expected !== undefined && resolved.expected !== 0
      ? { hasPriorSession, conflict: true }
      : _zeroPytestSessionResult(hasPriorSession);
  }
  const cats = _extractPytestSummaryCategories(body);
  if (resolved.expected !== undefined && cats.total !== resolved.expected) {
    return { hasPriorSession, conflict: true };
  }
  if (cats.total === 0) {
    return resolved.expected === 0 || (summaryDeselected ?? 0) > 0
      ? _zeroPytestSessionResult(hasPriorSession)
      : { hasPriorSession, conflict: false };
  }
  return {
    counts: _buildVerifierCounts({ collected: cats.total, ...cats }),
    expectedSelected: resolved.expected,
    hasPriorSession,
    conflict: false,
  };
}

/** Parses optional CTRF JSON summary, distinguishing malformed files from absence. */
function _parseCtrfSummary(ctrfJson: string | undefined): {
  counts?: VerifierTestCounts;
  malformed: boolean;
} {
  if (ctrfJson === undefined) {
    return { malformed: false };
  }
  try {
    const parsed = CTRF_SCHEMA.safeParse(JSON.parse(ctrfJson));
    if (!parsed.success) {
      return { malformed: true };
    }
    const summary = parsed.data.results.summary;
    const failed = summary.failed + (summary.errors ?? 0);
    const skipped = summary.skipped ?? 0;
    const other = (summary.pending ?? 0) + (summary.other ?? 0);
    return {
      counts: _buildVerifierCounts({
        collected: summary.tests,
        passed: summary.passed,
        failed,
        skipped,
        other,
      }),
      malformed: false,
    };
  } catch {
    return { malformed: true };
  }
}

/** Returns true iff two verifier test count summaries match on every category. */
function _verifierCountsAgree(
  left: Readonly<VerifierTestCounts>,
  right: Readonly<VerifierTestCounts>,
): boolean {
  return (
    left.collected === right.collected &&
    left.passed === right.passed &&
    left.failed === right.failed &&
    (left.skipped ?? 0) === (right.skipped ?? 0) &&
    (left.other ?? 0) === (right.other ?? 0)
  );
}

/** Reconciles all available final verifier count sources (CTRF and pytest). */
function _reconcileVerifierSources(
  input: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): { counts?: VerifierTestCounts; conflict: boolean } {
  const ctrf = _parseCtrfSummary(input.ctrfJson);
  if (ctrf.malformed) {
    return { conflict: true };
  }
  const pytest = _parseFinalPytestSession(input.stdoutText ?? "");
  if (pytest.conflict) {
    return { conflict: true };
  }
  if (ctrf.counts !== undefined && pytest.counts !== undefined) {
    return _verifierCountsAgree(ctrf.counts, pytest.counts)
      ? { counts: ctrf.counts, conflict: false }
      : { conflict: true };
  }
  if (ctrf.counts !== undefined) {
    if (
      pytest.hasPriorSession ||
      (pytest.expectedSelected !== undefined &&
        ctrf.counts.collected !== pytest.expectedSelected)
    ) {
      return { conflict: true };
    }
    return { counts: ctrf.counts, conflict: false };
  }
  if (pytest.counts !== undefined) {
    return { counts: pytest.counts, conflict: false };
  }
  if (pytest.expectedSelected !== undefined && pytest.expectedSelected > 0) {
    return { conflict: true };
  }
  return { conflict: false };
}

/**
 * Extracts and reconciles actual pytest test counts from verifier CTRF JSON
 * and/or an anchored pytest summary line (ignoring bootstrap/apt log noise),
 * returning `undefined` when sources are absent, malformed, or disagree.
 *
 * @param input Optional CTRF JSON text and/or pytest stdout log text.
 * @returns Reconciled counts or `undefined` when absent or conflicting.
 */
export function parseVerifierTestCounts(
  input: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): VerifierTestCounts | undefined {
  const reconciled = _reconcileVerifierSources(input);
  return reconciled.conflict ? undefined : reconciled.counts;
}

const HARBOR_ABORT_KILL_GRACE_MS = 2_000 as const;
const HARBOR_GROUP_EXIT_TIMEOUT_MS = 5_000 as const;
const HARBOR_GROUP_POLL_MS = 25 as const;

/** Returns true iff any process in POSIX process group `pgid` still exists. */
function _isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    return _errorCode(error) !== "ESRCH";
  }
}

/** Signals the entire spawned process group on POSIX (falling back to child). */
function _signalHarborProcessGroup(
  child: ReturnType<typeof spawn>,
  sig: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch (error: unknown) {
      if (_errorCode(error) === "ESRCH") {
        return;
      }
    }
  }
  child.kill(sig);
}

/** Polls until a POSIX process group reports `ESRCH` or `deadlineMs` expires. */
async function _pollProcessGroupGone(
  pgid: number,
  checkAlive: (targetPgid: number) => boolean,
  deadlineMs: number,
): Promise<boolean> {
  if (!checkAlive(pgid)) {
    return true;
  }
  if (Date.now() >= deadlineMs) {
    return false;
  }
  await new Promise<void>((resolveWait) => {
    setTimeout(resolveWait, HARBOR_GROUP_POLL_MS);
  });
  return _pollProcessGroupGone(pgid, checkAlive, deadlineMs);
}

/** Ensures all descendants in the spawned process group exit before returning. */
async function _ensureHarborGroupExited(
  child: ReturnType<typeof spawn>,
  options: Readonly<{
    graceMs: number;
    timeoutMs: number;
    checkAlive: (targetPgid: number) => boolean;
  }>,
): Promise<boolean> {
  if (process.platform === "win32" || child.pid === undefined) {
    return true;
  }
  const pgid = child.pid;
  if (!options.checkAlive(pgid)) {
    return true;
  }
  const finalDeadline = Date.now() + options.timeoutMs;
  const graceDeadline = Math.min(finalDeadline, Date.now() + options.graceMs);
  _signalHarborProcessGroup(child, "SIGTERM");
  if (await _pollProcessGroupGone(pgid, options.checkAlive, graceDeadline)) {
    return true;
  }
  _signalHarborProcessGroup(child, "SIGKILL");
  return _pollProcessGroupGone(pgid, options.checkAlive, finalDeadline);
}

/** Wires timeout and `AbortSignal` process-group termination timers onto a child. */
function _bindHarborChildTimers(
  child: ReturnType<typeof spawn>,
  signal: AbortSignal | undefined,
  abortKillGraceMs: number,
): () => void {
  let abortKillTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    _signalHarborProcessGroup(child, "SIGTERM");
    abortKillTimer = setTimeout(() => {
      _signalHarborProcessGroup(child, "SIGKILL");
    }, abortKillGraceMs);
    abortKillTimer.unref();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    _signalHarborProcessGroup(child, "SIGKILL");
  }, DEFAULT_HARBOR_TIMEOUT_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    if (abortKillTimer !== undefined) {
      clearTimeout(abortKillTimer);
    }
    signal?.removeEventListener("abort", onAbort);
  };
}

/**
 * Default native Harbor process runner spawning `uvx` in its own POSIX process
 * group without a shell. Drains stdout/stderr, propagates `invocation.signal`
 * to the full process group with `SIGTERM` -> `SIGKILL` escalation, and
 * verifies all creator descendants have exited before resolving.
 *
 * @param invocation Command, argv, cwd, env, and optional abort signal.
 * @param processOptions Optional grace/group-exit timing overrides for tests.
 * @returns Exit status and `creatorsStopped` confirmation flag.
 */
export function spawnHarborProcess(
  invocation: Readonly<OuterProcessInvocation>,
  processOptions: Readonly<SpawnHarborProcessOptions> = {},
): Promise<OuterProcessResult> {
  if (invocation.signal?.aborted === true) {
    return Promise.resolve({
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      creatorsStopped: true,
    });
  }
  const graceMs = processOptions.abortKillGraceMs ?? HARBOR_ABORT_KILL_GRACE_MS;
  const timeoutMs =
    processOptions.groupExitTimeoutMs ?? HARBOR_GROUP_EXIT_TIMEOUT_MS;
  const checkAlive = processOptions.checkGroupAlive ?? _isProcessGroupAlive;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(invocation.command, invocation.argv, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const cleanupTimers = _bindHarborChildTimers(
      child,
      invocation.signal,
      graceMs,
    );
    child.stdout.resume();
    child.stderr.resume();
    child.once("error", (error) => {
      cleanupTimers();
      if (child.pid !== undefined) {
        _signalHarborProcessGroup(child, "SIGKILL");
      }
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanupTimers();
      void _ensureHarborGroupExited(child, {
        graceMs,
        timeoutMs,
        checkAlive,
      }).then((creatorsStopped) => {
        resolvePromise({
          exitCode: code,
          signal,
          stdout: "",
          stderr: "",
          creatorsStopped,
        });
      });
    });
  });
}

type OuterControlState = {
  containerId?: string;
  setupDone: boolean;
  dispatched: boolean;
  nativeCancelled: boolean;
  slotAbortController: AbortController;
  inFlightRun?: Promise<RunSlotResult | undefined>;
  slotResult?: RunSlotResult;
  replayInstallPromise?: Promise<boolean>;
};

type OuterControlOptions = {
  slot: Readonly<Slot>;
  instructionBytes: Buffer;
  expectedStrippedSha256: string;
  verifierReplayBundleDir?: string;
  clock?: Readonly<MonotonicClock>;
  parentSignal?: AbortSignal;
  prepareSlotBeforeRun?: (containerId: string) => Promise<void>;
  executeSlot: (
    ctx: Readonly<{
      containerId: string;
      input: Buffer;
      startNs: bigint;
      deadlineNs: bigint;
      signal: AbortSignal;
    }>,
  ) => Promise<RunSlotResult>;
  cancelSlot: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay: (
    containerId: string,
    bundleDir: string,
  ) => Promise<void>;
};

/** Parses adapter monotonic `startNs` without resetting stale starts to now. */
function _resolveSafeStartNs(
  rawStartNs: string,
  clock?: Readonly<MonotonicClock>,
): bigint {
  const nowNs = clock !== undefined ? clock.nowNs() : process.hrtime.bigint();
  const parsed = BigInt(rawStartNs);
  if (parsed > nowNs) {
    throw new Error("Outer startNs cannot be ahead of host monotonic clock.");
  }
  return parsed;
}

type ControlReply = {
  accepted: boolean;
  reason?: string;
  status?: string;
  exitCode?: number | null;
};

/** Serializes grading-only verifier replay installation after confirmed stop. */
function _installReplayPostStop(
  containerId: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<boolean> {
  if (options.verifierReplayBundleDir === undefined) {
    return Promise.resolve(true);
  }
  if (state.replayInstallPromise !== undefined) {
    return state.replayInstallPromise;
  }
  const bundleDir = options.verifierReplayBundleDir;
  state.replayInstallPromise = options
    .installVerifierReplay(containerId, bundleDir)
    .then(() => {
      return true;
    })
    .catch(() => {
      return false;
    });
  return state.replayInstallPromise;
}

/** Finalizes `"run"` reply after confirming stop and installing replay bundle. */
async function _finalizeOuterRunReply(
  containerId: string,
  result: Readonly<RunSlotResult>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (!result.stopConfirmed) {
    return {
      accepted: false,
      reason: "stop_unconfirmed",
      status: "failed",
      exitCode: result.execution.exitCode,
    };
  }
  const replayReady = await _installReplayPostStop(containerId, state, options);
  if (!replayReady) {
    return { accepted: false, reason: "replay_install_failed" };
  }
  return {
    accepted: true,
    status:
      result.execution.supervisorTimeout === true ? "timed_out" : "completed",
    exitCode: result.execution.exitCode,
  };
}

/** Executes the validated `"run"` op once and gates verifier on confirmed stop. */
async function _handleOuterRunOp(
  msg: Readonly<Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "run" }>>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (
    !state.setupDone ||
    state.dispatched ||
    state.nativeCancelled ||
    state.slotAbortController.signal.aborted ||
    state.containerId !== msg.containerId ||
    msg.instructionSha256 !== options.expectedStrippedSha256
  ) {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  let startNs: bigint;
  try {
    startNs = _resolveSafeStartNs(msg.startNs, options.clock);
  } catch {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  const deadlineNs =
    startNs + BigInt(options.slot.agentSeconds) * 1_000_000_000n;
  state.dispatched = true;
  const runPromise = options
    .executeSlot({
      containerId: msg.containerId,
      input: options.instructionBytes,
      startNs,
      deadlineNs,
      signal: state.slotAbortController.signal,
    })
    .then((result) => {
      state.slotResult = result;
      return result;
    });
  state.inFlightRun = runPromise;
  const result = await runPromise;
  return _finalizeOuterRunReply(msg.containerId, result, state, options);
}

/** Cancels every candidate container ID without skipping mismatches. */
async function _cancelTargetContainers(
  targetIds: readonly string[],
  cancelSlot: (containerId: string) => Promise<void>,
): Promise<boolean> {
  const outcomes = await Promise.all(
    targetIds.map(async (targetId) => {
      try {
        await cancelSlot(targetId);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return outcomes.length > 0 && outcomes.every(Boolean);
}

/** Handles `"cancel"` by aborting preflight/run, revoking relay, stopping container(s), awaiting drain. */
async function _handleOuterCancelOp(
  msg: Readonly<Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "cancel" }>>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  state.nativeCancelled = true;
  if (!state.slotAbortController.signal.aborted) {
    state.slotAbortController.abort(new Error("Outer trial cancelled."));
  }
  options.revokeRelay?.();
  const targetIds = [
    ...new Set(
      [state.containerId, msg.containerId].filter((id): id is string => {
        return id !== undefined;
      }),
    ),
  ];
  const cancelStopOk = await _cancelTargetContainers(
    targetIds,
    options.cancelSlot,
  );
  if (state.inFlightRun !== undefined) {
    await state.inFlightRun.catch(() => {});
  }
  const idMatched =
    state.containerId !== undefined && state.containerId === msg.containerId;
  const stopConfirmed =
    idMatched && cancelStopOk && (state.slotResult?.stopConfirmed ?? false);
  if (!stopConfirmed) {
    return {
      accepted: false,
      reason: idMatched ? "stop_unconfirmed" : "container_id_mismatch",
    };
  }
  const replayReady = await _installReplayPostStop(
    msg.containerId,
    state,
    options,
  );
  return replayReady
    ? { accepted: true, status: "cancelled" }
    : { accepted: false, reason: "replay_install_failed" };
}

/** Handles `"setup"` by verifying `/app` writability and running pre-entry setup. */
async function _handleOuterSetupOp(
  msg: Readonly<Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "setup" }>>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (state.setupDone) {
    return { accepted: false, reason: "duplicate_setup" };
  }
  if (state.nativeCancelled || state.slotAbortController.signal.aborted) {
    return { accepted: false, reason: "cancelled" };
  }
  try {
    await options.verifyWorkerAppWritable?.(msg.containerId);
  } catch {
    return { accepted: false, reason: "app_not_writable" };
  }
  try {
    await options.prepareSlotBeforeRun?.(msg.containerId);
  } catch {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  state.setupDone = true;
  state.containerId = msg.containerId;
  return { accepted: true, status: "ready" };
}

/** Handles one validated message on the host-only outer control socket. */
async function _handleOuterControlMsg(
  rawText: string,
  token: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return { accepted: false, reason: "invalid_json" };
  }
  const parsed = CONTROL_MSG_SCHEMA.safeParse(rawJson);
  if (
    !parsed.success ||
    !_tokensEqual(parsed.data.token, token) ||
    parsed.data.arm !== options.slot.arm ||
    parsed.data.model !== options.slot.model
  ) {
    return { accepted: false, reason: "pin_mismatch" };
  }
  const msg = parsed.data;
  if (msg.op === "setup") {
    return _handleOuterSetupOp(msg, state, options);
  }
  if (msg.op === "cancel") {
    return _handleOuterCancelOp(msg, state, options);
  }
  return _handleOuterRunOp(msg, state, options);
}

/** Attaches half-open request/reply handling to one outer control socket conn. */
function _attachOuterControlConn(
  conn: Socket,
  token: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): void {
  let buf = "";
  conn.on("error", () => {});
  conn.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    if (Buffer.byteLength(buf, "utf8") > MAX_CONTROL_MSG_BYTES) {
      conn.destroy();
    }
  });
  conn.once("end", () => {
    void _handleOuterControlMsg(buf, token, state, options)
      .then((reply) => {
        conn.end(`${JSON.stringify(reply)}\n`, "utf8");
      })
      .catch(() => {
        conn.end(
          `${JSON.stringify({ accepted: false, reason: "internal_error" })}\n`,
          "utf8",
        );
      });
  });
}

type OuterControlHandle = {
  socketPath: string;
  token: string;
  getState: () => OuterControlState;
  abortAndStop: () => Promise<void>;
  close: () => Promise<void>;
};

/** Links parent `AbortSignal` to outer slot cancellation and relay cut. */
function _bindOuterParentAbort(
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): () => void {
  const onParentAbort = (): void => {
    state.nativeCancelled = true;
    if (!state.slotAbortController.signal.aborted) {
      state.slotAbortController.abort(new Error("Outer campaign aborted."));
    }
    options.revokeRelay?.();
  };
  if (options.parentSignal?.aborted === true) {
    onParentAbort();
  } else {
    options.parentSignal?.addEventListener("abort", onParentAbort, {
      once: true,
    });
  }
  return onParentAbort;
}

/** Builds the `OuterControlHandle` managing abort/stop and socket cleanup. */
function _createOuterControlHandle(input: {
  socketPath: string;
  token: string;
  dir: string;
  server: Server;
  state: OuterControlState;
  options: Readonly<OuterControlOptions>;
  onParentAbort: () => void;
}): OuterControlHandle {
  const { state, options, server, dir, onParentAbort } = input;
  let closed = false;
  return {
    socketPath: input.socketPath,
    token: input.token,
    getState: () => {
      return state;
    },
    abortAndStop: async () => {
      onParentAbort();
      await state.inFlightRun?.catch(() => {});
      if (
        state.containerId !== undefined &&
        state.slotResult?.stopConfirmed !== true
      ) {
        await options.cancelSlot(state.containerId);
      }
    },
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      options.parentSignal?.removeEventListener("abort", onParentAbort);
      await new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Starts the host-only single-slot 0600 Unix control socket for `MagpieAgent`. */
async function _startOuterControlServer(
  options: Readonly<OuterControlOptions>,
): Promise<OuterControlHandle> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-outer-ctl-")),
  );
  await chmod(dir, 0o700);
  const socketPath = join(dir, "outer.sock");
  const token = randomBytes(24).toString("hex");
  const state: OuterControlState = {
    setupDone: false,
    dispatched: false,
    nativeCancelled: false,
    slotAbortController: new AbortController(),
  };
  const onParentAbort = _bindOuterParentAbort(state, options);
  const server: Server = createServer({ allowHalfOpen: true }, (conn) => {
    _attachOuterControlConn(conn, token, state, options);
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolvePromise();
    });
  });
  await chmod(socketPath, 0o600);
  return _createOuterControlHandle({
    socketPath,
    token,
    dir,
    server,
    state,
    options,
    onParentAbort,
  });
}

/** Requires exactly one native Harbor trial directory under `<jobs>/<jobName>`. */
async function _findSingleTrialDir(
  jobsDir: string,
  jobName: string,
): Promise<string> {
  const jobRoot = join(jobsDir, jobName);
  const dirents = await readdir(jobRoot, { withFileTypes: true }).catch(() => {
    throw new Error(
      `Expected exactly one trial directory under ${jobName}, found none.`,
    );
  });
  const dirs = dirents
    .filter((entry) => {
      return entry.isDirectory() && !entry.name.startsWith(".");
    })
    .map((entry) => {
      return join(jobRoot, entry.name);
    })
    .sort();
  if (dirs.length !== 1 || dirs[0] === undefined) {
    throw new Error(
      `Expected exactly one trial directory under ${jobName}, found ${dirs.length}.`,
    );
  }
  return dirs[0];
}

/** Extracts numeric reward (0..1) from `result.json` and reconciles `reward.txt`. */
function _extractReconciledReward(
  rewardTxt: string | undefined,
  trialResult: Readonly<TrialResultRecord> | undefined,
): { reward: number | null; mismatch: boolean } {
  const map = trialResult?.verifier_result?.rewards;
  let resultReward: number | null = null;
  if (map !== undefined && map !== null) {
    const first =
      typeof map.reward === "number" ? map.reward : Object.values(map)[0];
    if (
      typeof first === "number" &&
      Number.isFinite(first) &&
      first >= 0 &&
      first <= 1
    ) {
      resultReward = first;
    }
  }
  if (resultReward === null) {
    return { reward: null, mismatch: false };
  }
  if (rewardTxt !== undefined && rewardTxt.trim() !== "") {
    const parsedFile = Number(rewardTxt.trim());
    if (
      !Number.isFinite(parsedFile) ||
      parsedFile < 0 ||
      parsedFile > 1 ||
      parsedFile !== resultReward
    ) {
      return { reward: null, mismatch: true };
    }
  }
  return { reward: resultReward, mismatch: false };
}

/** Validates task name, arm, model, and agent identity on `result.json`. */
function _validateTrialIdentity(
  trialResult: Readonly<TrialResultRecord>,
  slot: Readonly<Slot>,
  expectedHarborRef: string,
): ReasonCode | undefined {
  if (
    trialResult.task_name !== slot.task &&
    trialResult.task_name !== expectedHarborRef
  ) {
    return "pin_mismatch";
  }
  if (
    trialResult.agent_info !== undefined &&
    trialResult.agent_info.name !== "magpie-harbor"
  ) {
    return "pin_mismatch";
  }
  const modelName = trialResult.config?.agent?.model_name;
  if (
    modelName !== undefined &&
    modelName !== null &&
    modelName !== slot.model
  ) {
    return "pin_mismatch";
  }
  const configArm = trialResult.config?.agent?.kwargs?.arm;
  const metaArm = trialResult.agent_result?.metadata?.arm;
  const observedArms = [configArm, metaArm].filter((value): value is string => {
    return value !== undefined;
  });
  if (
    observedArms.length === 0 ||
    observedArms.some((arm) => {
      return arm !== slot.arm;
    })
  ) {
    return "pin_mismatch";
  }
  return undefined;
}

type NativeTrialEvidence = {
  nativeRunId: string;
  nativeTrialId: string | null;
  hasValidTerminalRecord: boolean;
  identityFault?: ReasonCode;
  exceptionType?: string;
  nativeAgentTimeout: boolean;
  verifierTimeout: boolean;
  rewardMismatch: boolean;
  countsConflict: boolean;
  reward: number | null;
  counts?: VerifierTestCounts;
};

/** Parses optional Harbor `result.json` strictly into a validated terminal record. */
function _parseTerminalTrialResult(
  resultText: string | undefined,
): TrialResultRecord | undefined {
  if (resultText === undefined) {
    return undefined;
  }
  try {
    const parsed = TRIAL_RESULT_SCHEMA.safeParse(JSON.parse(resultText));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Reads native Harbor trial `result.json`, `reward.txt`, and verifier logs. */
async function _readNativeTrialEvidence(
  jobsDir: string,
  jobName: string,
  slot: Readonly<Slot>,
  expectedHarborRef: string,
): Promise<NativeTrialEvidence> {
  const nativeRunId = `harbor-${sha256Hex(jobName).slice(0, 16)}`;
  const trialDir = await _findSingleTrialDir(jobsDir, jobName);
  const relTrial = relative(jobsDir, trialDir).split(sep).join("/");
  const nativeTrialId = `trial-${sha256Hex(relTrial).slice(0, 16)}`;
  const [resultText, rewardTxt, stdoutText, ctrfJson] = await Promise.all([
    _readOptionalUtf8(join(trialDir, "result.json"), "trial result.json"),
    _readOptionalUtf8(join(trialDir, "verifier", "reward.txt"), "reward.txt"),
    _readOptionalUtf8(
      join(trialDir, "verifier", "test-stdout.txt"),
      "test-stdout.txt",
    ),
    _readOptionalUtf8(join(trialDir, "verifier", "ctrf.json"), "ctrf.json"),
  ]);
  const trialResult = _parseTerminalTrialResult(resultText);
  const exceptionType = trialResult?.exception_info?.exception_type;
  const reconciled = _extractReconciledReward(rewardTxt, trialResult);
  const reconciledCounts = _reconcileVerifierSources({ ctrfJson, stdoutText });
  return {
    nativeRunId,
    nativeTrialId,
    hasValidTerminalRecord: trialResult !== undefined,
    identityFault:
      trialResult === undefined
        ? undefined
        : _validateTrialIdentity(trialResult, slot, expectedHarborRef),
    exceptionType,
    nativeAgentTimeout: exceptionType === "AgentTimeoutError",
    verifierTimeout: exceptionType === "VerifierTimeoutError",
    rewardMismatch: reconciled.mismatch,
    countsConflict: reconciledCounts.conflict,
    reward: reconciled.reward,
    counts: reconciledCounts.counts,
  };
}

/** Builds an observed count or tagged unknown when absent. */
function _toObserved(value: number | undefined): ObservedCount {
  return value === undefined
    ? { status: "unknown", reason: "unobserved" }
    : { status: "observed", value };
}

/** Builds an incomplete or faulted outer `Grade` record. */
function _buildNonPassingOuterGrade(options: {
  trial: Readonly<NativeTrialEvidence>;
  verifierStatus: Grade["verifierStatus"];
  outcome: "incomplete" | "fault";
  reasonCodes: readonly ReasonCode[];
}): Grade {
  return GRADE_SCHEMA.parse({
    nativeRunId: options.trial.nativeRunId,
    nativeGradeOrTrialId: options.trial.nativeTrialId,
    collected: _toObserved(options.trial.counts?.collected),
    passed: _toObserved(options.trial.counts?.passed),
    failed: _toObserved(options.trial.counts?.failed),
    verifierStatus: options.verifierStatus,
    outcome: options.outcome,
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [...new Set(options.reasonCodes)],
  });
}

/** Maps a non-timeout Harbor trial exception type to a safe `ReasonCode`. */
function _mapUnexpectedHarborException(exceptionType: string): ReasonCode {
  if (exceptionType === "MagpieStopUnconfirmedError") {
    return "stop_unconfirmed";
  }
  if (exceptionType === "MagpieInstructionMismatchError") {
    return "pin_mismatch";
  }
  return "grader_failed";
}

/** Detects non-zero native Harbor exit or missing/invalid terminal record. */
function _detectProcessOrRecordFault(
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade | undefined {
  const killedBySignal =
    processResult.signal !== null && processResult.signal !== undefined;
  if (killedBySignal || processResult.exitCode !== 0) {
    const reasons: ReasonCode[] = [
      killedBySignal ? "interrupted" : "process_error",
    ];
    if (!trial.hasValidTerminalRecord && trial.reward === null) {
      reasons.push("missing_reward");
    }
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: reasons,
    });
  }
  if (!trial.hasValidTerminalRecord) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes:
        trial.reward === null
          ? ["grader_failed", "missing_reward"]
          : ["grader_failed"],
    });
  }
  return undefined;
}

/** Checks for native Harbor process, terminal-record, identity, or exception faults. */
function _detectOuterInfrastructureFault(
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade | undefined {
  const baseFault = _detectProcessOrRecordFault(trial, processResult);
  if (baseFault !== undefined) {
    return baseFault;
  }
  if (trial.identityFault !== undefined) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: [trial.identityFault],
    });
  }
  if (trial.verifierTimeout) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "timeout",
      outcome: "incomplete",
      reasonCodes: ["grader_failed"],
    });
  }
  if (trial.exceptionType !== undefined && !trial.nativeAgentTimeout) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: [_mapUnexpectedHarborException(trial.exceptionType)],
    });
  }
  if (trial.rewardMismatch || trial.countsConflict) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: ["grader_failed"],
    });
  }
  return undefined;
}

/** Evaluates pass/fail and timeout flags for a complete outer trial grade. */
function _buildCompleteOuterGrade(
  execution: Readonly<Execution>,
  trial: Readonly<NativeTrialEvidence>,
  reward: number,
  counts: Readonly<VerifierTestCounts>,
): Grade {
  const anyTimeout =
    execution.supervisorTimeout === true || execution.nativeTimeout === true;
  const cleanAgent =
    execution.exitCode === 0 &&
    execution.terminalReason === "normal_stop" &&
    !anyTimeout &&
    execution.coverage === "complete";
  const verifierPassed =
    reward === 1 && counts.failed === 0 && counts.passed === counts.collected;
  return GRADE_SCHEMA.parse({
    nativeRunId: trial.nativeRunId,
    nativeGradeOrTrialId: trial.nativeTrialId,
    collected: _toObserved(counts.collected),
    passed: _toObserved(counts.passed),
    failed: _toObserved(counts.failed),
    verifierStatus: verifierPassed ? "passed" : "failed",
    outcome: verifierPassed ? "pass" : "fail",
    reward,
    timedPass: verifierPassed && cleanAgent,
    successAfterTimeout: verifierPassed && anyTimeout,
    complete: true,
    reasonCodes: verifierPassed ? ["ok"] : ["task_failed"],
  });
}

/** Returns true iff binary reward (0/1) agrees with fully accounted test counts. */
function _isBinaryRewardCoherentWithCounts(
  reward: number,
  counts: Readonly<VerifierTestCounts>,
): boolean {
  if (reward !== 0 && reward !== 1) {
    return false;
  }
  const skipped = counts.skipped ?? 0;
  const other = counts.other ?? 0;
  if (
    counts.collected <= 0 ||
    counts.passed < 0 ||
    counts.failed < 0 ||
    skipped < 0 ||
    other < 0 ||
    counts.passed + counts.failed + skipped + other !== counts.collected
  ) {
    return false;
  }
  if (reward === 1) {
    return counts.failed === 0 && counts.passed === counts.collected;
  }
  return counts.failed > 0;
}

/** Reconciles validated native Harbor trial results, process status, and reward. */
function _reconcileOuterGrade(
  execution: Readonly<Execution>,
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade {
  const fault = _detectOuterInfrastructureFault(trial, processResult);
  if (fault !== undefined) {
    return fault;
  }
  if (trial.reward === null) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "missing",
      outcome: "incomplete",
      reasonCodes: ["missing_reward"],
    });
  }
  if (trial.counts === undefined || trial.counts.collected <= 0) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "incomplete",
      reasonCodes: ["no_tests_collected"],
    });
  }
  if (!_isBinaryRewardCoherentWithCounts(trial.reward, trial.counts)) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: ["grader_failed"],
    });
  }
  return _buildCompleteOuterGrade(execution, trial, trial.reward, trial.counts);
}

type AssembleOuterAttemptOptions = {
  options: Readonly<RunOuterOptions>;
  slot: Readonly<Slot>;
  instructionBytes: Buffer;
  instructionSha256: string;
  verifierHash: string;
  slotResult: Readonly<RunSlotResult>;
  execution: Readonly<Execution>;
  grade: Readonly<Grade>;
};

/** Builds first-request fingerprints and paired overhead fields for outer rows. */
function _buildOuterRequestFields(
  slotResult: Readonly<RunSlotResult>,
  execution: Readonly<Execution>,
  taskBytes: number,
): Pick<Attempt, "firstRequestFingerprints" | "pairedOverheadInputs"> {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  const initial = slotResult.initial;
  return {
    firstRequestFingerprints:
      initial === undefined
        ? unknown
        : {
            systemPromptSha256: initial.systemPromptSha256,
            systemPromptBytes: initial.systemPromptBytes,
            toolsSha256: initial.toolsSha256,
            toolsBytes: initial.toolsTotalBytes,
          },
    pairedOverheadInputs: {
      calibrationStepBytes:
        initial === undefined
          ? unknown
          : {
              status: "observed",
              value: initial.resourceByteCounts.totalBytes,
            },
      firstPromptTokens: execution.firstPromptTokens,
      taskBytes,
    },
  };
}

/** Collects safe invalidation reason codes for an outer attempt. */
function _collectOuterInvalidations(
  ctx: Readonly<AssembleOuterAttemptOptions>,
): ReasonCode[] {
  const reasons = new Set<ReasonCode>(ctx.slotResult.failureReasons);
  if (!ctx.slotResult.stopConfirmed) {
    reasons.add("stop_unconfirmed");
  }
  if (ctx.execution.coverage !== "complete") {
    reasons.add("accounting_incomplete");
  }
  if (!ctx.grade.complete) {
    ctx.grade.reasonCodes.forEach((code) => {
      reasons.add(code);
    });
  }
  return [...reasons];
}

/** Assembles and validates the final outer `Attempt` row. */
function _assembleOuterAttempt(
  ctx: Readonly<AssembleOuterAttemptOptions>,
): Attempt {
  const reasons = _collectOuterInvalidations(ctx);
  const taskBytes = ctx.instructionBytes.byteLength;
  const requestFields = _buildOuterRequestFields(
    ctx.slotResult,
    ctx.execution,
    taskBytes,
  );
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId: ctx.options.campaignId ?? DEFAULT_CAMPAIGN_ID,
    slot: ctx.slot,
    attemptGroup: ctx.options.attemptGroup ?? 1,
    valid: reasons.length === 0,
    invalidationReasons: reasons,
    fixtureOrInstructionHash: `sha256:${ctx.instructionSha256}`,
    verifierHash: `sha256:${ctx.verifierHash}`,
    configId: ctx.options.configId ?? DEFAULT_CONFIG_ID,
    actualOrder: ctx.options.actualOrder ?? ctx.slot.order,
    warmState: ctx.slotResult.warmState,
    reloaded: ctx.slotResult.reloaded,
    startedAtUtc: ctx.slotResult.startedAtUtc,
    elapsedMs: ctx.slotResult.elapsedMs,
    terminationLatencyMs: {
      status: "observed",
      value: ctx.slotResult.terminationLatencyMs,
    },
    taskBytes,
    ...requestFields,
    execution: ctx.execution,
    grade: ctx.grade,
  });
}

/** Default installer invoking `evals/magpie/outer/replay.py install-container`. */
function _createDefaultReplayInstaller(
  outerDir: string,
): (containerId: string, bundleDir: string) => Promise<void> {
  const replayScript = join(outerDir, "replay.py");
  return async (containerId, bundleDir) => {
    await execFileAsync("python3", [
      "-B",
      replayScript,
      "install-container",
      "--stop-confirmed",
      "--container-id",
      containerId,
      "--bundle",
      bundleDir,
    ]);
  };
}

type CreateSlotOuterControlOptions = {
  runOptions: Readonly<RunOuterOptions>;
  slot: Readonly<Slot>;
  repoRoot: string;
  outerDir: string;
  relayPort: number;
  relayToken: string;
  instructionBytes: Buffer;
  expectedStrippedSha256: string;
};

/**
 * Resolves a pinned `sha256:...` image digest from `taskImage` (`sha256:...`
 * or `ref@sha256:...`) for pre-dispatch `assertContainerIsolation` checks.
 *
 * @param taskImage Optional digest-pinned task image ID or digest reference.
 * @returns Normalized `sha256:...` digest, or `undefined` when omitted.
 */
export function resolveExpectedImageDigest(
  taskImage: string | undefined,
): string | undefined {
  if (taskImage === undefined) {
    return undefined;
  }
  const trimmed = taskImage.trim();
  if (IMAGE_DIGEST_RE.test(trimmed)) {
    return trimmed;
  }
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex > 0) {
    const candidate = trimmed.slice(atIndex + 1);
    if (IMAGE_DIGEST_RE.test(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Outer taskImage must be pinned by a sha256 digest (sha256:... or ref@sha256:...).",
  );
}

type OuterPreSetupState = {
  residency?: ModelResidencyResult;
  baselineVerified: boolean;
};

/** Runs baseline, isolation, cgroup, and warm-up checks BEFORE timed Harbor `run`. */
function _createPreEntryOuterSetup(
  options: Readonly<CreateSlotOuterControlOptions>,
  preSetup: OuterPreSetupState,
): (containerId: string) => Promise<void> {
  const slotOpts = options.runOptions.slotOptions;
  const expectedImageDigest =
    slotOpts?.expectedImageDigest ??
    resolveExpectedImageDigest(options.runOptions.taskImage);
  return async (containerId) => {
    if (slotOpts?.skipBaselineVerify !== true) {
      await verifyBaseline(options.repoRoot);
      preSetup.baselineVerified = true;
    }
    const driver = slotOpts?.driver ?? createDockerDriver();
    const inspection = await driver.inspectContainer(containerId);
    assertContainerIsolation(inspection, expectedImageDigest, {
      profile: slotOpts?.isolationProfile ?? "harbor-main",
    });
    await driver.verifyWorkerCgroup(
      containerId,
      slotOpts?.cgroupName ?? WORKER_CGROUP_NAME,
    );
    const ollamaClient =
      slotOpts?.ollamaClient ??
      (await createPinnedOllamaClient(slotOpts?.upstream));
    preSetup.residency = await ensureModelResidency({
      client: ollamaClient,
      previouslyWarm: slotOpts?.previouslyWarm ?? false,
      expectedModelDigest: slotOpts?.expectedModelDigest,
      expectedActiveContext: slotOpts?.expectedActiveContext,
    });
  };
}

/** Creates the default `runSlot` executor bound to live authenticated TCP relay. */
function _createDefaultOuterSlotExecutor(
  options: Readonly<CreateSlotOuterControlOptions>,
  relayRef: { active?: Readonly<Relay>; revoked: boolean },
  preSetup: Readonly<OuterPreSetupState>,
): OuterControlOptions["executeSlot"] {
  const slotOpts = options.runOptions.slotOptions;
  const expectedImageDigest =
    slotOpts?.expectedImageDigest ??
    resolveExpectedImageDigest(options.runOptions.taskImage);
  return async (ctx) => {
    const result = await runSlot({
      ...slotOpts,
      slot: options.slot,
      containerId: ctx.containerId,
      input: ctx.input,
      startNs: ctx.startNs,
      deadlineNs: ctx.deadlineNs,
      signal: ctx.signal,
      repoRoot: options.repoRoot,
      skipBaselineVerify:
        slotOpts?.skipBaselineVerify === true || preSetup.baselineVerified,
      previouslyWarm:
        preSetup.residency !== undefined ? true : slotOpts?.previouslyWarm,
      expectedImageDigest,
      relayListenHost: slotOpts?.relayListenHost ?? "0.0.0.0",
      relayListenPort: slotOpts?.relayListenPort ?? options.relayPort,
      relayAuthToken: slotOpts?.relayAuthToken ?? options.relayToken,
      isolationProfile: slotOpts?.isolationProfile ?? "harbor-main",
      onRelayReady: (relay) => {
        relayRef.active = relay;
        if (relayRef.revoked) {
          relay.cutDelivery();
        }
        slotOpts?.onRelayReady?.(relay);
      },
    });
    if (preSetup.residency?.reloaded === true && !result.reloaded) {
      return { ...result, warmState: "reloaded", reloaded: true };
    }
    return result;
  };
}

/** Creates the parent control server bound to one verified outer slot. */
function _createSlotOuterControl(
  options: Readonly<CreateSlotOuterControlOptions>,
): Promise<OuterControlHandle> {
  const { runOptions } = options;
  const relayRef: { active?: Readonly<Relay>; revoked: boolean } = {
    revoked: false,
  };
  const preSetup: OuterPreSetupState = { baselineVerified: false };
  const useLiveAppPreflight =
    runOptions.verifyWorkerAppWritable === undefined &&
    runOptions.executeSlot === undefined &&
    runOptions.slotOptions?.driver === undefined;
  return _startOuterControlServer({
    slot: options.slot,
    instructionBytes: options.instructionBytes,
    expectedStrippedSha256: options.expectedStrippedSha256,
    verifierReplayBundleDir: runOptions.verifierReplayBundleDir,
    clock: runOptions.slotOptions?.clock,
    parentSignal: runOptions.signal ?? runOptions.slotOptions?.signal,
    prepareSlotBeforeRun:
      runOptions.executeSlot === undefined
        ? _createPreEntryOuterSetup(options, preSetup)
        : undefined,
    executeSlot:
      runOptions.executeSlot ??
      _createDefaultOuterSlotExecutor(options, relayRef, preSetup),
    cancelSlot:
      runOptions.cancelSlot ??
      ((containerId) => {
        return stopSlot(containerId, {
          driver: runOptions.slotOptions?.driver,
        });
      }),
    revokeRelay: () => {
      relayRef.revoked = true;
      runOptions.revokeRelay?.();
      relayRef.active?.cutDelivery();
    },
    verifyWorkerAppWritable:
      runOptions.verifyWorkerAppWritable ??
      (useLiveAppPreflight ? verifyWorkerAppWritable : undefined),
    installVerifierReplay:
      runOptions.installVerifierReplay ??
      _createDefaultReplayInstaller(options.outerDir),
  });
}

/** Validates slot, local job/compose pins, fresh job dir, and canonical roots. */
async function _validateOuterPaths(options: Readonly<RunOuterOptions>) {
  const slot = SLOT_SCHEMA.parse(options.slot);
  if (slot.tier !== "outer") {
    throw new Error(
      `runOuter requires an outer slot, got tier '${slot.tier}'.`,
    );
  }
  const repoRoot = await realpath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outerTask = loadOuterTasks(repoRoot).tasks.find((task) => {
    return task.id === slot.task;
  });
  if (outerTask === undefined) {
    throw new Error(`Outer slot references unknown outer task '${slot.task}'.`);
  }
  const outerDir = join(repoRoot, "evals", "magpie", "outer");
  const jobConfigPath = options.jobConfigPath ?? join(outerDir, "job.yaml");
  const composePath = options.composePath ?? join(outerDir, "compose.yaml");
  await verifyOuterJobConfig({ jobConfigPath, composePath });
  const [canonicalTaskDir, canonicalJobs] = await Promise.all([
    _assertCanonicalDir(options.taskDir, "taskDir"),
    _assertCanonicalDir(options.jobs, "jobs dir"),
  ]);
  const jobName = `${slot.pairId}-${slot.arm}`;
  if (await _pathExistsNoFollow(join(canonicalJobs, jobName))) {
    throw new Error(
      `Outer Harbor job directory already exists for slot ${jobName}.`,
    );
  }
  return {
    slot,
    expectedHarborRef: outerTask.harborRef,
    jobName,
    repoRoot,
    outerDir,
    jobConfigPath,
    canonicalTaskDir,
    canonicalJobs,
  };
}

/** Creates a private 0700 host temp directory returning its canonical path. */
async function _createPrivateTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  return dir;
}

/** Allocates a free host TCP port for the per-slot authenticated relay. */
async function _reserveEphemeralRelayPort(): Promise<number> {
  const probe = createServer();
  try {
    await new Promise<void>((resolvePromise, reject) => {
      probe.once("error", reject);
      probe.listen(0, "0.0.0.0", () => {
        probe.off("error", reject);
        resolvePromise();
      });
    });
    const addr = probe.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Failed to allocate host TCP relay port.");
    }
    return addr.port;
  } finally {
    await new Promise<void>((resolvePromise) => {
      probe.close(() => {
        resolvePromise();
      });
    });
  }
}

/** Resolves optional host Docker/uv settings for outer Harbor invocations. */
async function _resolveOuterHostTools(options: Readonly<RunOuterOptions>) {
  const isLive = options.runProcess === undefined;
  const [dockerHost, uvPythonInstallDir, dockerComposePluginPath] =
    await Promise.all([
      options.dockerHost !== undefined
        ? resolveDockerHost({ explicit: options.dockerHost })
        : isLive
          ? resolveDockerHost()
          : Promise.resolve(undefined),
      options.uvPythonInstallDir !== undefined
        ? resolveUvPythonInstallDir({ explicit: options.uvPythonInstallDir })
        : isLive
          ? resolveUvPythonInstallDir()
          : Promise.resolve(undefined),
      options.dockerComposePluginPath !== undefined
        ? resolveDockerComposePluginPath({
            explicit: options.dockerComposePluginPath,
          })
        : isLive
          ? resolveDockerComposePluginPath()
          : Promise.resolve(undefined),
    ]);
  return { dockerHost, uvPythonInstallDir, dockerComposePluginPath };
}

/** Creates private `emptyHome` and links `docker-compose` when resolved. */
async function _createOuterEmptyHome(
  dockerComposePluginPath?: string,
): Promise<string> {
  const emptyHome = await _createPrivateTempDir("magpie-harbor-home-");
  if (dockerComposePluginPath === undefined) {
    return emptyHome;
  }
  try {
    await linkDockerComposePlugin(emptyHome, dockerComposePluginPath);
    return emptyHome;
  } catch (error: unknown) {
    await rm(emptyHome, { recursive: true, force: true });
    throw error;
  }
}

/** Loads instruction bytes, verifier hash, relay port, and host tool paths. */
async function _loadOuterPrepInputs(
  options: Readonly<RunOuterOptions>,
  canonicalTaskDir: string,
) {
  const [instructionBytes, hostTools, testsTree, relayPort] = await Promise.all(
    [
      _readRegularNoFollow(
        join(canonicalTaskDir, "instruction.md"),
        "instruction.md",
      ),
      _resolveOuterHostTools(options),
      hashDirectoryTree(join(canonicalTaskDir, "tests")),
      options.slotOptions?.relayListenPort !== undefined
        ? Promise.resolve(options.slotOptions.relayListenPort)
        : _reserveEphemeralRelayPort(),
    ],
  );
  return { instructionBytes, hostTools, testsTree, relayPort };
}

/**
 * Sanitizes a Harbor `session_id` to Harbor 0.30.0's exact Docker Compose
 * `--project-name` format (lowercase, leading `'0'` if non-alphanumeric,
 * non-`[a-z0-9_-]` replaced with `'-'`).
 *
 * @param sessionId Raw Harbor environment session identifier.
 * @returns Sanitized Docker Compose project name.
 */
export function sanitizeHarborComposeProjectName(sessionId: string): string {
  const lowered = sessionId.toLowerCase();
  const prefixed = /^[a-z0-9]/.test(lowered) ? lowered : `0${lowered}`;
  return prefixed.replace(/[^a-z0-9_-]/g, "-");
}

/** Splits non-empty trimmed lines from `docker` stdout. */
function _splitNonEmptyLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== "";
    });
}

/** Executes one host `docker` command with sterile env and bounded timeout. */
function _createOuterDockerExec(
  options: Readonly<{ dockerHost?: string; toolPath?: string }>,
): (argv: readonly string[]) => Promise<string> {
  const env: Record<string, string> = {
    PATH: options.toolPath ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...(options.dockerHost !== undefined
      ? { DOCKER_HOST: options.dockerHost }
      : {}),
  };
  return async (argv) => {
    const { stdout } = await execFileAsync("docker", [...argv], {
      env,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    return stdout;
  };
}

/** Inspects `com.docker.compose.project` labels on candidate container IDs. */
async function _inspectContainerProjects(
  containerIds: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const names = await Promise.all(
    containerIds.map(async (id) => {
      const raw = await execDocker([
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project"}}',
        id,
      ]).catch(() => {
        return "";
      });
      const trimmed = raw.trim();
      return trimmed !== "" && trimmed !== "<no value>" ? trimmed : undefined;
    }),
  );
  return names.filter((name): name is string => {
    return name !== undefined;
  });
}

/** Discovers Harbor Compose project names from job dirs, container, and slot label. */
async function _discoverOuterComposeProjects(
  options: Readonly<ConfirmOuterProjectDeletedContext>,
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const projects = new Set<string>();
  const jobRoot = join(options.jobsDir, options.jobName);
  const dirents = await readdir(jobRoot, { withFileTypes: true }).catch(() => {
    return [];
  });
  dirents.forEach((entry) => {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      projects.add(sanitizeHarborComposeProjectName(`${entry.name}__env`));
    }
  });
  const slotContainerIds = _splitNonEmptyLines(
    await execDocker([
      "ps",
      "-aq",
      "--filter",
      `label=${OUTER_SLOT_LABEL_KEY}=${options.slotToken}`,
    ]),
  );
  const inspectTargets = [
    ...new Set([
      ...slotContainerIds,
      ...(options.containerId !== undefined ? [options.containerId] : []),
    ]),
  ];
  const inspectedProjects = await _inspectContainerProjects(
    inspectTargets,
    execDocker,
  );
  inspectedProjects.forEach((proj) => {
    projects.add(proj);
  });
  return [...projects];
}

/** Builds Docker label filters matching a slot token and discovered projects. */
function _buildOuterLabelFilters(
  slotToken: string,
  projects: readonly string[],
): string[] {
  return [
    `label=${OUTER_SLOT_LABEL_KEY}=${slotToken}`,
    ...projects.map((project) => {
      return `label=com.docker.compose.project=${project}`;
    }),
  ];
}

/** Lists all Docker container IDs matching slot label or discovered projects. */
async function _listOuterProjectContainerIds(
  slotToken: string,
  projects: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const filters = _buildOuterLabelFilters(slotToken, projects);
  const lists = await Promise.all(
    filters.map(async (filter) => {
      return _splitNonEmptyLines(
        await execDocker(["ps", "-aq", "--filter", filter]),
      );
    }),
  );
  return [...new Set(lists.flat())];
}

/** Best-effort removal of matching Docker volumes and networks for a slot. */
async function _removeOuterProjectVolumesAndNetworks(
  slotToken: string,
  projects: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<void> {
  const filters = _buildOuterLabelFilters(slotToken, projects);
  const queryIds = (kind: "volume" | "network") => {
    return Promise.all(
      filters.map((filter) => {
        return execDocker([kind, "ls", "-q", "--filter", filter])
          .then(_splitNonEmptyLines)
          .catch(() => {
            return [];
          });
      }),
    );
  };
  const [volLists, netLists] = await Promise.all([
    queryIds("volume"),
    queryIds("network"),
  ]);
  const vols = [...new Set(volLists.flat())];
  const nets = [...new Set(netLists.flat())];
  if (vols.length > 0) {
    await execDocker(["volume", "rm", "-f", ...vols]).catch(() => {});
  }
  if (nets.length > 0) {
    await execDocker(["network", "rm", ...nets]).catch(() => {});
  }
}

/**
 * Confirms that every Docker container (main AND sidecars) belonging to a
 * Harbor outer trial Compose project or slot label is deleted, removing any
 * leftovers and verifying zero remaining containers via Docker before
 * returning. Throws `stop_unconfirmed` if Docker fails or any container lives.
 *
 * @param options Tracked slot token, job dir/name, optional container ID, and exec hook.
 */
export async function confirmOuterProjectContainersDeleted(
  options: Readonly<ConfirmOuterProjectDeletedContext>,
): Promise<void> {
  const execDocker = options.execDocker ?? _createOuterDockerExec(options);
  try {
    const projects = await _discoverOuterComposeProjects(options, execDocker);
    const initialIds = await _listOuterProjectContainerIds(
      options.slotToken,
      projects,
      execDocker,
    );
    if (initialIds.length > 0) {
      await execDocker(["rm", "-f", ...initialIds]).catch(() => {});
    }
    await _removeOuterProjectVolumesAndNetworks(
      options.slotToken,
      projects,
      execDocker,
    );
    const remainingIds = await _listOuterProjectContainerIds(
      options.slotToken,
      projects,
      execDocker,
    );
    if (remainingIds.length > 0) {
      throw createBoundaryFaultError({
        faultCode: "stop_unconfirmed",
        resourceId: "outer-compose:teardown",
        retryHint:
          "Confirm Harbor main and sidecar container deletion before clearing the machine lock.",
      });
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("stop_unconfirmed")) {
      throw error;
    }
    throw createBoundaryFaultError({
      faultCode: "stop_unconfirmed",
      resourceId: "outer-compose:teardown",
      retryHint:
        "Verify Docker daemon access and confirm Harbor container deletion before retrying.",
    });
  }
}

/** Prepares validated outer slot, hashes, empty HOME, and control server. */
async function _prepareOuterRun(options: Readonly<RunOuterOptions>) {
  const paths = await _validateOuterPaths(options);
  const { instructionBytes, hostTools, testsTree, relayPort } =
    await _loadOuterPrepInputs(options, paths.canonicalTaskDir);
  const expectedStrippedSha256 = sha256Hex(
    stripHarborCanary(instructionBytes.toString("utf8")),
  );
  const relayToken =
    options.slotOptions?.relayAuthToken ?? randomBytes(24).toString("hex");
  const outerProjectToken = `magpie-outer-${randomBytes(8).toString("hex")}`;
  const emptyHome = await _createOuterEmptyHome(
    hostTools.dockerComposePluginPath,
  );
  try {
    const control = await _createSlotOuterControl({
      runOptions: options,
      slot: paths.slot,
      repoRoot: paths.repoRoot,
      outerDir: paths.outerDir,
      relayPort,
      relayToken,
      instructionBytes,
      expectedStrippedSha256,
    });
    return {
      ...paths,
      instructionBytes,
      instructionSha256: sha256Hex(instructionBytes),
      expectedStrippedSha256,
      verifierHash: testsTree.treeHash,
      control,
      emptyHome,
      relayPort,
      relayToken,
      outerProjectToken,
      dockerHost: hostTools.dockerHost,
      uvPythonInstallDir: hostTools.uvPythonInstallDir,
    };
  } catch (error: unknown) {
    await rm(emptyHome, { recursive: true, force: true });
    throw error;
  }
}

type PreparedOuterRun = Awaited<ReturnType<typeof _prepareOuterRun>>;

/** Builds the `uvx` process invocation for one prepared Harbor run. */
function _buildHarborInvocation(
  options: Readonly<RunOuterOptions>,
  prep: Readonly<PreparedOuterRun>,
  signal: AbortSignal,
): OuterProcessInvocation {
  return {
    command: "uvx",
    argv: buildHarborRunArgv({
      taskDir: prep.canonicalTaskDir,
      arm: prep.slot.arm,
      jobConfig: prep.jobConfigPath,
      jobName: prep.jobName,
      jobsDir: prep.canonicalJobs,
    }),
    cwd: prep.outerDir,
    env: buildHarborToolEnv({
      emptyHome: prep.emptyHome,
      uvCacheDir: options.uvCacheDir ?? join(prep.emptyHome, "uv-cache"),
      uvPythonInstallDir: prep.uvPythonInstallDir,
      uvToolDir: options.uvToolDir,
      moduleRoot: prep.outerDir,
      controlSocket: prep.control.socketPath,
      controlToken: prep.control.token,
      instructionSha256: prep.expectedStrippedSha256,
      taskImage: options.taskImage,
      supervisorImage: options.supervisorImage,
      stagedRuntime: options.stagedRuntime,
      stagedNode: options.stagedNode,
      relayPort: prep.relayPort,
      relayToken: prep.relayToken,
      outerSlotId: prep.outerProjectToken,
      path: options.toolPath,
      dockerHost: prep.dockerHost,
    }),
    signal,
  };
}

type OuterProjectConfirmer = {
  shouldConfirm: boolean;
  confirm: () => Promise<void>;
};

/** Builds a memoized project deletion confirmer for live or injected runners. */
function _createOuterProjectConfirmer(
  options: Readonly<RunOuterOptions>,
  prep: Readonly<PreparedOuterRun>,
): OuterProjectConfirmer {
  const shouldConfirm =
    options.confirmOuterProjectDeleted !== undefined ||
    options.runProcess === undefined;
  let pending: Promise<void> | undefined;
  return {
    shouldConfirm,
    confirm: () => {
      if (!shouldConfirm) {
        return Promise.resolve();
      }
      if (pending === undefined) {
        const confirm =
          options.confirmOuterProjectDeleted ??
          confirmOuterProjectContainersDeleted;
        pending = confirm({
          slotToken: prep.outerProjectToken,
          jobName: prep.jobName,
          jobsDir: prep.canonicalJobs,
          containerId: prep.control.getState().containerId,
          dockerHost: prep.dockerHost,
          toolPath: options.toolPath,
        });
      }
      return pending;
    },
  };
}

type OuterNativeProcessTracker = {
  signal: AbortSignal;
  trackRun: (runPromise: Promise<OuterProcessResult>) => void;
  getSettled: () => Promise<void>;
  areCreatorsStopped: () => boolean;
  isTeardownRequested: () => boolean;
  requestTeardown: () => void;
  detachParentAbort: () => void;
};

/** Links a parent `AbortSignal` to a child `AbortController`, returning detach. */
function _linkParentAbortController(
  controller: AbortController,
  parentSignal?: AbortSignal,
): () => void {
  const onParentAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(
        parentSignal?.reason ?? new Error("Outer Harbor trial aborted."),
      );
    }
  };
  if (parentSignal?.aborted === true) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }
  return () => {
    parentSignal?.removeEventListener("abort", onParentAbort);
  };
}

/** Tracks native Harbor process settlement, abort linkage, and creator exit. */
function _createOuterNativeTracker(
  parentSignal?: AbortSignal,
): OuterNativeProcessTracker {
  const controller = new AbortController();
  const detachParentAbort = _linkParentAbortController(
    controller,
    parentSignal,
  );
  let finished = false;
  let teardownRequested = false;
  let creatorsStopped = true;
  let settledPromise: Promise<void> = Promise.resolve();
  return {
    signal: controller.signal,
    trackRun: (runPromise) => {
      creatorsStopped = false;
      settledPromise = runPromise.then(
        (result) => {
          finished = true;
          creatorsStopped = result.creatorsStopped !== false;
        },
        (error: unknown) => {
          finished = true;
          creatorsStopped = _errorCode(error) === "ENOENT";
        },
      );
    },
    getSettled: () => {
      return settledPromise;
    },
    areCreatorsStopped: () => {
      return creatorsStopped;
    },
    isTeardownRequested: () => {
      return teardownRequested;
    },
    requestTeardown: () => {
      teardownRequested = true;
      if (!finished && !controller.signal.aborted) {
        controller.abort(new Error("Outer Harbor teardown requested."));
      }
    },
    detachParentAbort,
  };
}

/** Runs one teardown pass confirming creator exit, stop/absence, and close. */
async function _runSharedOuterTeardownOnce(
  prep: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  projectConfirmer: Readonly<OuterProjectConfirmer>,
  hasReturnedAttempt: () => boolean,
): Promise<void> {
  tracker.requestTeardown();
  await tracker.getSettled().catch(() => {});
  const creatorsStopped = tracker.areCreatorsStopped();
  try {
    const skipUnconfirmedFakeStop =
      hasReturnedAttempt() &&
      !projectConfirmer.shouldConfirm &&
      prep.control.getState().slotResult?.stopConfirmed === false;
    let stopError: unknown;
    if (!skipUnconfirmedFakeStop) {
      try {
        await prep.control.abortAndStop();
      } catch (error: unknown) {
        stopError = error;
      }
    }
    if (!creatorsStopped) {
      await projectConfirmer.confirm().catch(() => {});
      throw createBoundaryFaultError({
        faultCode: "stop_unconfirmed",
        resourceId: "outer-native:creators",
        retryHint:
          "Confirm all Harbor native creator processes have exited before releasing the machine lock.",
      });
    }
    if (projectConfirmer.shouldConfirm) {
      await projectConfirmer.confirm();
      return;
    }
    if (stopError !== undefined) {
      throw stopError;
    }
  } finally {
    await prep.control.close();
  }
}

/** Builds ONE single-flight idempotent teardown shared by `finally` and caller. */
function _createHarborTeardown(
  prep: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  projectConfirmer: Readonly<OuterProjectConfirmer>,
  hasReturnedAttempt: () => boolean,
): () => Promise<void> {
  let teardownPromise: Promise<void> | undefined;
  return () => {
    tracker.requestTeardown();
    if (teardownPromise === undefined) {
      teardownPromise = _runSharedOuterTeardownOnce(
        prep,
        tracker,
        projectConfirmer,
        hasReturnedAttempt,
      );
    }
    return teardownPromise;
  };
}

/** Runs `uvx --offline harbor@0.30.0 run` and requires validated dispatch. */
async function _invokeHarborRun(
  options: Readonly<RunOuterOptions>,
  prep: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  teardown: () => Promise<void>,
): Promise<{
  slotResult: RunSlotResult;
  nativeCancelled: boolean;
  processResult: OuterProcessResult;
}> {
  const runner = options.runProcess ?? spawnHarborProcess;
  await options.onTeardownRegistered?.(teardown, {
    outerProjectToken: prep.outerProjectToken,
    jobName: prep.jobName,
  });
  if (tracker.isTeardownRequested() || tracker.signal.aborted) {
    throw new Error("Outer Harbor trial aborted before launch.");
  }
  const runPromise = runner(
    _buildHarborInvocation(options, prep, tracker.signal),
  );
  tracker.trackRun(runPromise);
  const processResult = await runPromise;
  const state = prep.control.getState();
  await state.inFlightRun?.catch(() => {});
  if (!state.dispatched || state.slotResult === undefined) {
    throw new Error(
      "Outer Harbor trial did not complete a validated supervisor dispatch.",
    );
  }
  return {
    slotResult: state.slotResult,
    nativeCancelled: state.nativeCancelled,
    processResult,
  };
}

/** Runs Harbor, reads native trial evidence, and assembles the outer attempt. */
async function _executeAndReconcileOuter(
  options: Readonly<RunOuterOptions>,
  prep: Readonly<PreparedOuterRun>,
  tracker: Readonly<OuterNativeProcessTracker>,
  teardown: () => Promise<void>,
): Promise<Attempt> {
  const dispatched = await _invokeHarborRun(options, prep, tracker, teardown);
  const trial = await _readNativeTrialEvidence(
    prep.canonicalJobs,
    prep.jobName,
    prep.slot,
    prep.expectedHarborRef,
  );
  const nativeTimeout = trial.nativeAgentTimeout || dispatched.nativeCancelled;
  const execution: Execution = {
    ...dispatched.slotResult.execution,
    nativeTimeout,
    terminalReason:
      nativeTimeout &&
      dispatched.slotResult.execution.supervisorTimeout !== true
        ? "native_timeout"
        : dispatched.slotResult.execution.terminalReason,
  };
  const grade = _reconcileOuterGrade(
    execution,
    trial,
    dispatched.processResult,
  );
  return _assembleOuterAttempt({
    options,
    slot: prep.slot,
    instructionBytes: prep.instructionBytes,
    instructionSha256: prep.instructionSha256,
    verifierHash: prep.verifierHash,
    slotResult: dispatched.slotResult,
    execution,
    grade,
  });
}

/**
 * Bridges one sealed `uvx --offline harbor@0.30.0 run` trial to the host
 * supervisor, validates local job/compose pins and canary-stripped/raw
 * instruction hashes, gates verifier access on confirmed shutdown and relay
 * revocation, reconciles native trial results/reward/counts even after failure
 * or timeout, and keeps reward after agent timeout diagnostic only.
 *
 * @param options Scheduled outer `slot`, staged `taskDir`, private `jobs` root.
 * @returns Schema-validated sanitized `Attempt` record.
 */
export async function runOuter(
  options: Readonly<RunOuterOptions>,
): Promise<Attempt> {
  const prep = await _prepareOuterRun(options);
  const projectConfirmer = _createOuterProjectConfirmer(options, prep);
  const tracker = _createOuterNativeTracker(
    options.signal ?? options.slotOptions?.signal,
  );
  let primaryError: unknown;
  let hasPrimaryError = false;
  let teardownError: unknown;
  let attempt: Attempt | undefined;
  const teardown = _createHarborTeardown(
    prep,
    tracker,
    projectConfirmer,
    () => {
      return attempt !== undefined;
    },
  );
  try {
    attempt = await _executeAndReconcileOuter(options, prep, tracker, teardown);
  } catch (error: unknown) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    try {
      await teardown();
    } catch (error: unknown) {
      teardownError = error;
    }
    tracker.detachParentAbort();
    await rm(prep.emptyHome, { recursive: true, force: true });
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
  if (teardownError !== undefined) {
    throw teardownError;
  }
  return attempt!;
}
