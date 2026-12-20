import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { EVAL_CWD } from "../barePi/barePi.ts";
import { SCHEDULE_MODEL } from "../schedule/schedule.ts";
import {
  buildDefaultHostToolPath,
  SUPERVISOR_UID_GID,
} from "../supervisor/docker.ts";
import {
  AGENT_IMPORT,
  CONTROL_SOCKET_ENV,
  CONTROL_TOKEN_ENV,
  HARBOR_PIN,
  IMAGE_DIGEST_RE,
  INSTRUCTION_SHA_ENV,
  OUTER_SLOT_ID_ENV,
  readCanonicalRegularFile,
} from "./outerTypes.ts";
import type {
  BuildHarborRunArgvOptions,
  BuildHarborToolEnvOptions,
  VerifyOuterJobConfigOptions,
} from "./outerTypes.ts";

const CANARY_LINE_RE = /^(?:<!--.*canary.*-->|#.*canary.*)$/i;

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

/** Returns true iff `securityOptions` enables `no-new-privileges`. */
function _hasNoNewPrivileges(securityOptions: readonly string[]): boolean {
  return securityOptions.some((option) => {
    return (
      option === "no-new-privileges:true" || option === "no-new-privileges"
    );
  });
}

/** Returns true iff `volumes` mounts `slot_relay` at `/run/m2/relay`. */
function _hasSlotRelayVolume(
  volumes: ReadonlyArray<z.infer<typeof COMPOSE_VOLUME_SCHEMA>>,
): boolean {
  return volumes.some((volume) => {
    return (
      volume.type === "volume" &&
      volume.source === "slot_relay" &&
      volume.target === "/run/m2/relay"
    );
  });
}

/** Validates isolation invariants on `main`, `loopback`, and `forwarder`. */
function _assertSafeOuterCompose(composeDoc: Readonly<OuterComposeDoc>): void {
  const { main, loopback, forwarder } = composeDoc.services;
  const workspaceMount = main.volumes.find((volume) => {
    return volume.target === "/opt/m2/workspace";
  });
  const binaryMount = main.volumes.find((volume) => {
    return volume.target === "/opt/m2/bin";
  });
  const mainHasSlotRelay = main.volumes.some((volume) => {
    return volume.source === "slot_relay" || volume.target === "/run/m2/relay";
  });
  const homeTmpfs = main.tmpfs.find((entry) => {
    return entry.startsWith("/run/m2/home:");
  });
  const mainOk =
    workspaceMount?.read_only === true &&
    binaryMount?.read_only === true &&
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
    readCanonicalRegularFile(options.jobConfigPath, "outer job.yaml"),
    readCanonicalRegularFile(options.composePath, "outer compose.yaml"),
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
 * @param options Task directory, arm, job config, slot job name, and jobs dir.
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

/**
 * Extracts a pinned `sha256:...` image digest from `taskImage` (`sha256:...`
 * or `ref@sha256:...`) for pre-dispatch `assertContainerIsolation` checks.
 *
 * @param taskImage Optional digest-pinned task image ID or digest reference.
 * @returns Normalized `sha256:...` digest, or `undefined` when omitted.
 */
export function getExpectedImageDigestFromManifest(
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
