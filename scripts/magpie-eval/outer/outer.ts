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
import { sha256Hex } from "../baseline/baseline.ts";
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
import {
  buildDefaultHostToolPath,
  linkDockerComposePlugin,
  resolveDockerComposePluginPath,
  resolveDockerHost,
  resolveUvPythonInstallDir,
  SUPERVISOR_UID_GID,
  verifyWorkerAppWritable,
} from "../supervisor/docker.ts";
import { runSlot, stopSlot } from "../supervisor/supervisor.ts";
import type {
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
const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CANARY_LINE_RE = /^(?:<!--.*canary.*-->|#.*canary.*)$/i;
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
};

/** Result of executing one native `uvx harbor` invocation. */
export type OuterProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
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
  path?: string;
  dockerHost?: string;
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
    }>,
  ) => Promise<RunSlotResult>;
  cancelSlot?: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay?: (
    containerId: string,
    bundleDir: string,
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

const OUTER_COMPOSE_SCHEMA = z.strictObject({
  services: z.strictObject({
    main: z.strictObject({
      image: z.string().min(1),
      pull_policy: z.literal("never"),
      network_mode: z.literal("none"),
      working_dir: z.literal(EVAL_CWD),
      privileged: z.literal(false),
      security_opt: z.array(z.string()).min(1),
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
      logging: LOGGING_SCHEMA,
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_SCHEMA).min(1),
      command: z.array(z.string().min(1)).min(1),
    }),
  }),
  volumes: z.strictObject({
    slot_relay: z.strictObject({
      driver: z.literal("local"),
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

const TRIAL_RESULT_SCHEMA = z.looseObject({
  id: z.string().optional(),
  task_name: z.string().optional(),
  trial_name: z.string().optional(),
  verifier_result: z
    .looseObject({
      rewards: z.record(z.string(), z.number().finite()).nullable().optional(),
    })
    .nullable()
    .optional(),
  exception_info: z
    .looseObject({
      exception_type: z.string(),
    })
    .nullable()
    .optional(),
});

const CTRF_SCHEMA = z.looseObject({
  results: z.looseObject({
    summary: z.looseObject({
      tests: z.number().int().min(0),
      passed: z.number().int().min(0),
      failed: z.number().int().min(0),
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
  ];
  optionalPairs.forEach(([key, value]) => {
    if (value !== undefined) {
      env[key] = value;
    }
  });
  return env;
}

/** Parses counts from the last anchored pytest summary line (allowing CRLF). */
function _parseAnchoredPytestSummary(
  text: string,
): VerifierTestCounts | undefined {
  const lastMatch = [...text.matchAll(PYTEST_SUMMARY_LINE_RE)].at(-1);
  if (lastMatch !== undefined) {
    const body = lastMatch[1] ?? "";
    if (/\bno tests ran\b/i.test(body)) {
      return { collected: 0, passed: 0, failed: 0 };
    }
    const passedMatch = /\b([0-9]+)\s+passed\b/.exec(body);
    const failedMatch = /\b([0-9]+)\s+failed\b/.exec(body);
    const errorMatch = /\b([0-9]+)\s+errors?\b/.exec(body);
    if (passedMatch !== null || failedMatch !== null || errorMatch !== null) {
      const passed =
        passedMatch === null ? 0 : Number.parseInt(passedMatch[1] ?? "0", 10);
      const failed =
        (failedMatch === null
          ? 0
          : Number.parseInt(failedMatch[1] ?? "0", 10)) +
        (errorMatch === null ? 0 : Number.parseInt(errorMatch[1] ?? "0", 10));
      return { collected: passed + failed, passed, failed };
    }
  }
  if (/\bno tests ran\b/i.test(text) || /\bcollected 0 items\b/i.test(text)) {
    return { collected: 0, passed: 0, failed: 0 };
  }
  return undefined;
}

/**
 * Extracts actual pytest test counts from verifier CTRF JSON or an anchored
 * pytest summary line (ignoring bootstrap/apt log noise).
 *
 * @param input Optional CTRF JSON text and/or pytest stdout log text.
 * @returns Parsed `{ collected, passed, failed }` or `undefined` when absent.
 */
export function parseVerifierTestCounts(
  input: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): VerifierTestCounts | undefined {
  if (input.ctrfJson !== undefined) {
    try {
      const parsed = CTRF_SCHEMA.safeParse(JSON.parse(input.ctrfJson));
      if (parsed.success) {
        const summary = parsed.data.results.summary;
        return {
          collected: summary.tests,
          passed: summary.passed,
          failed: summary.failed,
        };
      }
    } catch {
      // Fall through to anchored pytest summary parsing.
    }
  }
  return _parseAnchoredPytestSummary(input.stdoutText ?? "");
}

/** Default native process runner spawning `uvx` without a shell. */
function _spawnHarborProcess(
  invocation: Readonly<OuterProcessInvocation>,
): Promise<OuterProcessResult> {
  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(invocation.command, invocation.argv, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, DEFAULT_HARBOR_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, stdout, stderr });
    });
  });
}

type OuterControlState = {
  containerId?: string;
  setupDone: boolean;
  dispatched: boolean;
  nativeCancelled: boolean;
  inFlightRun?: Promise<RunSlotResult | undefined>;
  slotResult?: RunSlotResult;
  replayInstallPromise?: Promise<boolean>;
};

type OuterControlOptions = {
  slot: Readonly<Slot>;
  instructionBytes: Buffer;
  expectedStrippedSha256: string;
  verifierReplayBundleDir?: string;
  executeSlot: (
    ctx: Readonly<{ containerId: string; input: Buffer; startNs: bigint }>,
  ) => Promise<RunSlotResult>;
  cancelSlot: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay: (
    containerId: string,
    bundleDir: string,
  ) => Promise<void>;
};

/** Clamps adapter monotonic `startNs` safely against host `hrtime.bigint()`. */
function _resolveSafeStartNs(rawStartNs: string): bigint {
  const nowNs = process.hrtime.bigint();
  const parsed = BigInt(rawStartNs);
  if (parsed <= nowNs && nowNs - parsed < 60_000_000_000n) {
    return parsed;
  }
  return nowNs;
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
    status: result.execution.supervisorTimeout ? "timed_out" : "completed",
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
    state.containerId !== msg.containerId ||
    msg.instructionSha256 !== options.expectedStrippedSha256
  ) {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  state.dispatched = true;
  const runPromise = options
    .executeSlot({
      containerId: msg.containerId,
      input: options.instructionBytes,
      startNs: _resolveSafeStartNs(msg.startNs),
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

/** Handles `"cancel"` by revoking relay, stopping container(s), awaiting drain. */
async function _handleOuterCancelOp(
  msg: Readonly<Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "cancel" }>>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  state.nativeCancelled = true;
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
    if (state.setupDone) {
      return { accepted: false, reason: "duplicate_setup" };
    }
    try {
      await options.verifyWorkerAppWritable?.(msg.containerId);
    } catch {
      return { accepted: false, reason: "app_not_writable" };
    }
    state.setupDone = true;
    state.containerId = msg.containerId;
    return { accepted: true, status: "ready" };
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
  close: () => Promise<void>;
};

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
  };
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
  return {
    socketPath,
    token,
    getState: () => {
      return state;
    },
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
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

/** Extracts numeric reward (0..1) from `verifier/reward.txt` or `result.json`. */
function _extractReward(
  rewardTxt: string | undefined,
  trialResult: Readonly<TrialResultRecord> | undefined,
): number | null {
  if (rewardTxt !== undefined && rewardTxt.trim() !== "") {
    const parsed = Number(rewardTxt.trim());
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  }
  const map = trialResult?.verifier_result?.rewards;
  if (map !== undefined && map !== null) {
    const first =
      typeof map.reward === "number" ? map.reward : Object.values(map)[0];
    if (
      typeof first === "number" &&
      Number.isFinite(first) &&
      first >= 0 &&
      first <= 1
    ) {
      return first;
    }
  }
  return null;
}

type NativeTrialEvidence = {
  nativeRunId: string;
  nativeTrialId: string | null;
  nativeAgentTimeout: boolean;
  verifierTimeout: boolean;
  reward: number | null;
  counts?: VerifierTestCounts;
};

/** Reads native Harbor trial `result.json`, `reward.txt`, and verifier logs. */
async function _readNativeTrialEvidence(
  jobsDir: string,
  jobName: string,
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
  let trialResult: TrialResultRecord | undefined;
  if (resultText !== undefined) {
    try {
      const parsed = TRIAL_RESULT_SCHEMA.safeParse(JSON.parse(resultText));
      if (parsed.success) {
        trialResult = parsed.data;
      }
    } catch {
      // Corrupt or truncated result.json leaves trialResult undefined for incomplete grading.
    }
  }
  const excType = trialResult?.exception_info?.exception_type ?? "";
  return {
    nativeRunId,
    nativeTrialId,
    nativeAgentTimeout: excType === "AgentTimeoutError",
    verifierTimeout: excType === "VerifierTimeoutError",
    reward: _extractReward(rewardTxt, trialResult),
    counts: parseVerifierTestCounts({ ctrfJson, stdoutText }),
  };
}

/** Builds an observed count or tagged unknown when absent. */
function _toObserved(value: number | undefined): ObservedCount {
  return value === undefined
    ? { status: "unknown", reason: "unobserved" }
    : { status: "observed", value };
}

/** Builds an incomplete outer `Grade` for verifier timeout, missing reward, or 0 tests. */
function _buildIncompleteOuterGrade(
  trial: Readonly<NativeTrialEvidence>,
  verifierStatus: Grade["verifierStatus"],
  reasonCode: ReasonCode,
): Grade {
  return GRADE_SCHEMA.parse({
    nativeRunId: trial.nativeRunId,
    nativeGradeOrTrialId: trial.nativeTrialId,
    collected: _toObserved(trial.counts?.collected),
    passed: _toObserved(trial.counts?.passed),
    failed: _toObserved(trial.counts?.failed),
    verifierStatus,
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [reasonCode],
  });
}

/** Reconciles native Harbor trial results and reward with parent execution. */
function _reconcileOuterGrade(
  execution: Readonly<Execution>,
  trial: Readonly<NativeTrialEvidence>,
): Grade {
  if (trial.verifierTimeout) {
    return _buildIncompleteOuterGrade(trial, "timeout", "grader_failed");
  }
  if (trial.reward === null) {
    return _buildIncompleteOuterGrade(trial, "missing", "missing_reward");
  }
  if (trial.counts === undefined || trial.counts.collected <= 0) {
    return _buildIncompleteOuterGrade(trial, "error", "no_tests_collected");
  }
  const anyTimeout = execution.supervisorTimeout || execution.nativeTimeout;
  const cleanAgent =
    execution.exitCode === 0 &&
    execution.terminalReason === "normal_stop" &&
    !anyTimeout &&
    execution.coverage === "complete";
  const verifierPassed =
    trial.reward === 1 &&
    trial.counts.failed === 0 &&
    trial.counts.passed === trial.counts.collected;
  return GRADE_SCHEMA.parse({
    nativeRunId: trial.nativeRunId,
    nativeGradeOrTrialId: trial.nativeTrialId,
    collected: _toObserved(trial.counts.collected),
    passed: _toObserved(trial.counts.passed),
    failed: _toObserved(trial.counts.failed),
    verifierStatus: verifierPassed ? "passed" : "failed",
    outcome: verifierPassed ? "pass" : "fail",
    reward: trial.reward,
    timedPass: verifierPassed && cleanAgent,
    successAfterTimeout: verifierPassed && anyTimeout,
    complete: true,
    reasonCodes: verifierPassed ? ["ok"] : ["task_failed"],
  });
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

/** Creates the default `runSlot` executor bound to live authenticated TCP relay. */
function _createDefaultOuterSlotExecutor(
  options: Readonly<CreateSlotOuterControlOptions>,
  relayRef: { active?: Readonly<Relay>; revoked: boolean },
): OuterControlOptions["executeSlot"] {
  const slotOpts = options.runOptions.slotOptions;
  const expectedImageDigest =
    slotOpts?.expectedImageDigest ??
    resolveExpectedImageDigest(options.runOptions.taskImage);
  return (ctx) => {
    return runSlot({
      ...slotOpts,
      slot: options.slot,
      containerId: ctx.containerId,
      input: ctx.input,
      startNs: ctx.startNs,
      repoRoot: options.repoRoot,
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
  };
}

/** Creates the parent control server bound to one verified outer slot. */
function _createSlotOuterControl(
  options: Readonly<CreateSlotOuterControlOptions>,
): Promise<OuterControlHandle> {
  const relayRef: { active?: Readonly<Relay>; revoked: boolean } = {
    revoked: false,
  };
  const revokeRelay = (): void => {
    relayRef.revoked = true;
    options.runOptions.revokeRelay?.();
    relayRef.active?.cutDelivery();
  };
  const useLiveAppPreflight =
    options.runOptions.verifyWorkerAppWritable === undefined &&
    options.runOptions.executeSlot === undefined &&
    options.runOptions.slotOptions?.driver === undefined;
  return _startOuterControlServer({
    slot: options.slot,
    instructionBytes: options.instructionBytes,
    expectedStrippedSha256: options.expectedStrippedSha256,
    verifierReplayBundleDir: options.runOptions.verifierReplayBundleDir,
    executeSlot:
      options.runOptions.executeSlot ??
      _createDefaultOuterSlotExecutor(options, relayRef),
    cancelSlot:
      options.runOptions.cancelSlot ??
      ((containerId) => {
        return stopSlot(containerId, {
          driver: options.runOptions.slotOptions?.driver,
        });
      }),
    revokeRelay,
    verifyWorkerAppWritable:
      options.runOptions.verifyWorkerAppWritable ??
      (useLiveAppPreflight ? verifyWorkerAppWritable : undefined),
    installVerifierReplay:
      options.runOptions.installVerifierReplay ??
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
  loadOuterTasks(repoRoot);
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
      path: options.toolPath,
      dockerHost: prep.dockerHost,
    }),
  };
}

/** Runs `uvx --offline harbor@0.30.0 run` and requires validated dispatch. */
async function _invokeHarborRun(
  options: Readonly<RunOuterOptions>,
  prep: Readonly<PreparedOuterRun>,
): Promise<{ slotResult: RunSlotResult; nativeCancelled: boolean }> {
  const runner = options.runProcess ?? _spawnHarborProcess;
  await runner(_buildHarborInvocation(options, prep));
  const state = prep.control.getState();
  if (state.inFlightRun !== undefined) {
    await state.inFlightRun.catch(() => {});
  }
  if (!state.dispatched || state.slotResult === undefined) {
    throw new Error(
      "Outer Harbor trial did not complete a validated supervisor dispatch.",
    );
  }
  return {
    slotResult: state.slotResult,
    nativeCancelled: state.nativeCancelled,
  };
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
  try {
    const dispatched = await _invokeHarborRun(options, prep);
    const trial = await _readNativeTrialEvidence(
      prep.canonicalJobs,
      prep.jobName,
    );
    const nativeTimeout =
      trial.nativeAgentTimeout || dispatched.nativeCancelled;
    const execution: Execution = {
      ...dispatched.slotResult.execution,
      nativeTimeout,
      terminalReason:
        nativeTimeout && !dispatched.slotResult.execution.supervisorTimeout
          ? "native_timeout"
          : dispatched.slotResult.execution.terminalReason,
    };
    const grade = _reconcileOuterGrade(execution, trial);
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
  } finally {
    await prep.control.close();
    await rm(prep.emptyHome, { recursive: true, force: true });
  }
}
