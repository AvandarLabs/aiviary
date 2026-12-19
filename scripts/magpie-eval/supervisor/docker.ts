import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  symlink,
} from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { EVAL_CWD } from "../barePi/barePi.ts";
import {
  buildColimaCgroupCommand,
  createBoundaryFaultError,
  detectActiveDockerContext,
  execColimaCgroupCommand,
  resolveCgroupBackend,
  resolveFullContainerId,
} from "./cgroup.ts";
import type { ColimaCgroupOp } from "./cgroup.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

/** Default delegated cgroup v2 leaf reserved exclusively for worker processes. */
export const WORKER_CGROUP_NAME = "magpie-worker" as const;

/** Unprivileged UID:GID assigned exclusively to task worker executions. */
export const WORKER_UID_GID = "10001:10001" as const;

/** Supervisor and task-side forwarder UID:GID distinct from worker UID 10001. */
export const SUPERVISOR_UID_GID = "10002:10002" as const;

const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CGROUP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROBE_FILE_NAME_RE = /^\.[A-Za-z0-9._-]{4,64}$/;
const ROOT_USER_RE = /^(?:0|root)(?::.*)?$/i;
const WORKER_USER_RE = /^(?:10001(?::.*)?|[^:]*:10001)$/;
const WORKER_PID_RE = /__MAGPIE_WORKER_PID__([0-9]+)\r?\n/;
const DOCKER_HOST_RE = /^(?:unix|tcp|http|https|ssh|fd|npipe):\/\/[^\0\r\n]+$/;
const STANDARD_HOST_TOOL_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
] as const;
const GATE_FIFO_DIR = "/tmp/magpie-gates" as const;
const DEFAULT_GATE_OPEN_TIMEOUT_MS = 5_000;
const DEFAULT_GATE_JOIN_TIMEOUT_MS = 6_000;
const ALLOWED_INNER_MOUNT_DESTINATIONS = new Set<string>([
  "/opt/m2/workspace",
  "/opt/m2/bin",
  "/run/m2/relay",
]);
const ALLOWED_HARBOR_MAIN_MOUNT_DESTINATIONS = new Set<string>([
  "/opt/m2/workspace",
  "/opt/m2/bin",
  "/logs/agent",
  "/logs/verifier",
  "/logs/artifacts",
]);
const FORBIDDEN_MOUNT_SOURCE_PATTERNS: readonly RegExp[] = [
  /docker\.sock/i,
  /^\/(?:Users|home)(?:\/[^/]+)?\/?$/i,
  /^\/root(?:\/|$)/i,
  /^\/etc(?:\/|$)/i,
  /^\/var\/run(?:\/|$)/i,
  /(?:^|\/)(?:hidden|reference|solutions?)(?:\/|$)/i,
  /(?:^|\/)\.(?:git|ssh|aws|gnupg|docker|pi|crow|magpie|magpie-legacy|pigeon|ollama|config)(?:\/|$)/i,
];

/** Validated mount entry reported by `docker inspect`. */
export type ContainerMount = {
  source: string;
  destination: string;
  readOnly: boolean;
};

/** Subset of `docker inspect` fields verified before slot dispatch. */
export type ContainerInspection = {
  id: string;
  imageDigest: string;
  networkMode: string;
  user: string;
  privileged: boolean;
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  mounts: ContainerMount[];
};

/** Parameters passed to `SupervisorDockerDriver.execInWorkerCgroup`. */
export type WorkerExecOptions = {
  containerId: string;
  cgroupName: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  input: Uint8Array;
  relayUrl?: URL;
  relaySocketPath?: string;
  onStdoutLine: (line: string) => void;
};

/** Parameters for building `docker exec` argv for a gated unprivileged worker. */
export type BuildWorkerExecArgvOptions = {
  containerId: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
  gateFifoPath: string;
  argv: readonly string[];
};

/** Signal union recognized for worker exit reporting. */
export type WorkerExitSignal =
  | "SIGINT"
  | "SIGTERM"
  | "SIGKILL"
  | "SIGHUP"
  | "SIGABRT";

/** Handle returned by `execInWorkerCgroup` exposing unified launch/cancel control. */
export type WorkerExecHandle = {
  exitPromise: Promise<{
    exitCode: number | null;
    signal: WorkerExitSignal | null;
  }>;
  cancelLaunch?: () => Promise<boolean | void>;
  waitLaunchSettled?: () => Promise<boolean | void>;
};

/** Optional bounded timing configuration for `startGatedWorkerLifecycle`. */
export type GatedWorkerLifecycleConfig = {
  gateOpenTimeoutMs?: number;
  gateJoinTimeoutMs?: number;
};

/** Spawned child process interface used by `startGatedWorkerLifecycle`. */
export type GatedWorkerSpawnHandle = {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  stdin: NodeJS.WritableStream;
  kill: (signal: NodeJS.Signals) => void;
  onceError: (cb: (error: Error) => void) => void;
  onceClose: (
    cb: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) => void;
};

/** Injectable low-level operations for the unified gated worker launch lifecycle. */
export type GatedWorkerLifecycleOps = {
  createGateFifo: (containerId: string, gateFifoPath: string) => Promise<void>;
  spawnGatedChild: (
    options: Readonly<BuildWorkerExecArgvOptions>,
  ) => GatedWorkerSpawnHandle;
  attachWorkerPid: (
    options: Readonly<{
      containerId: string;
      cgroupName: string;
      pid: string;
    }>,
  ) => Promise<void>;
  openGateFifo: (
    options: Readonly<{
      containerId: string;
      gateFifoPath: string;
      signal: AbortSignal;
      timeoutMs: number;
    }>,
  ) => Promise<void>;
  killGatedWorkerPid: (
    containerId: string,
    pid: string,
    execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
  ) => Promise<void>;
  unlinkGateFifo: (
    containerId: string,
    gateFifoPath: string,
    execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
  ) => Promise<void>;
};

/** Result of attempting to kill and verify empty a worker cgroup. */
export type KillCgroupResult = {
  confirmed: boolean;
};

/** Injectable container + cgroup supervision interface for real Docker or fakes. */
export type SupervisorDockerDriver = {
  inspectContainer: (containerId: string) => Promise<ContainerInspection>;
  verifyWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
  execInWorkerCgroup: (
    options: Readonly<WorkerExecOptions>,
  ) => WorkerExecHandle;
  freezeWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
  killWorkerCgroup: (
    containerId: string,
    cgroupName: string,
    timeoutMs: number,
  ) => Promise<KillCgroupResult>;
  unfreezeWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
};

const COMPOSE_VOLUME_ENTRY_SCHEMA = z.strictObject({
  type: z.enum(["bind", "volume"]),
  source: z.string().min(1),
  target: z.string().min(1),
  read_only: z.boolean().optional(),
});

const RUNTIME_COMPOSE_SCHEMA = z.strictObject({
  services: z.strictObject({
    supervisor: z.strictObject({
      image: z.string().min(1),
      user: z.literal(SUPERVISOR_UID_GID),
      read_only: z.literal(true),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      extra_hosts: z.array(z.string()).min(1),
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_ENTRY_SCHEMA).min(1),
      tmpfs: z.array(z.string()).min(1),
    }),
    task: z.strictObject({
      image: z.string().min(1),
      network_mode: z.literal("none"),
      user: z.literal(SUPERVISOR_UID_GID),
      working_dir: z.literal(EVAL_CWD),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_ENTRY_SCHEMA).min(1),
      tmpfs: z.array(z.string()).min(1),
    }),
  }),
  volumes: z.strictObject({
    slot_relay: z.strictObject({
      driver: z.literal("local"),
    }),
  }),
});

/** Validated schema of `evals/magpie/runtime/compose.yaml`. */
export type RuntimeComposeSpec = z.infer<typeof RUNTIME_COMPOSE_SCHEMA>;

const DOCKER_INSPECT_RAW_SCHEMA = z.looseObject({
  Id: z.string().min(1),
  Image: z.string().min(1),
  Config: z.looseObject({
    User: z.string().default(""),
  }),
  HostConfig: z.looseObject({
    NetworkMode: z.string().min(1),
    Privileged: z.boolean().default(false),
    CapDrop: z.array(z.string()).nullable().optional(),
    CapAdd: z.array(z.string()).nullable().optional(),
    SecurityOpt: z.array(z.string()).nullable().optional(),
  }),
  Mounts: z
    .array(
      z.looseObject({
        Source: z.string().default(""),
        Name: z.string().optional(),
        Destination: z.string().min(1),
        RW: z.boolean().default(true),
      }),
    )
    .default([]),
});

/** Validates a Docker container identifier before passing it to `execFile`. */
function _assertValidContainerId(containerId: string): void {
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw new Error(`Invalid Docker container ID: ${containerId}`);
  }
}

/** Validates a cgroup v2 leaf name against path traversal or injection. */
function _assertValidCgroupName(cgroupName: string): void {
  if (!CGROUP_NAME_RE.test(cgroupName)) {
    throw new Error(`Invalid worker cgroup name: ${cgroupName}`);
  }
}

/** Normalizes a raw `NodeJS.Signals` value to our allowed exit signal union. */
function _normalizeSignal(
  signal: NodeJS.Signals | null,
): WorkerExitSignal | null {
  if (
    signal === "SIGINT" ||
    signal === "SIGTERM" ||
    signal === "SIGKILL" ||
    signal === "SIGHUP" ||
    signal === "SIGABRT"
  ) {
    return signal;
  }
  return null;
}

/**
 * Builds the `docker exec -u 0` argv array used for all host-controlled root
 * cgroup setup, placement, freeze, kill, and unfreeze operations.
 *
 * @param containerId Target task container ID.
 * @param args Command and arguments executed as UID 0 inside the container.
 * @returns Direct `docker` argv array (no shell).
 */
export function buildDockerControlArgv(
  containerId: string,
  args: readonly string[],
): string[] {
  _assertValidContainerId(containerId);
  return ["exec", "-u", "0", containerId, ...args];
}

/**
 * Builds root control args provisioning `/app` non-recursively for worker UID
 * `10001:10001` (`mode 0755`) while preserving existing input files and modes.
 *
 * @returns Command argv passed to `_execDockerControl` or `buildDockerControlArgv`.
 */
export function buildWorkerAppProvisionArgs(): string[] {
  return [
    "sh",
    "-c",
    'test -d "$1" && test ! -L "$1" && chown 10001:10001 "$1" && chmod 0755 "$1"',
    "magpie-app-provision",
    EVAL_CWD,
  ];
}

/**
 * Builds the `docker exec -u 10001:10001` argv performing a disposable
 * create-write-verify-remove preflight check inside `/app` under sterile env.
 *
 * @param containerId Target task container ID.
 * @param probeFileName Dot-prefixed disposable filename inside `/app`.
 * @returns Direct `docker` argv array (no host shell).
 */
export function buildWorkerAppWritePreflightArgv(
  containerId: string,
  probeFileName: string,
): string[] {
  _assertValidContainerId(containerId);
  if (!PROBE_FILE_NAME_RE.test(probeFileName)) {
    throw new Error(
      `Invalid /app write preflight probe name: ${probeFileName}`,
    );
  }
  return [
    "exec",
    "-u",
    WORKER_UID_GID,
    "-w",
    EVAL_CWD,
    containerId,
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    "/bin/sh",
    "-c",
    'probe="$1"; test -d /app && test ! -L /app && (set -C; printf "ok\\n" > "/app/$probe") && test -f "/app/$probe" && rm -f "/app/$probe" && test ! -e "/app/$probe"',
    "magpie-app-preflight",
    probeFileName,
  ];
}

/** Runs one `docker` command and maps failures to sanitized boundary faults. */
async function _execDockerSafe(
  argv: readonly string[],
  resourceId: string,
  retryHint: string,
  execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("docker", [...argv], {
      ...(execOptions?.timeoutMs !== undefined
        ? { timeout: execOptions.timeoutMs, killSignal: "SIGKILL" as const }
        : {}),
      ...(execOptions?.signal !== undefined
        ? { signal: execOptions.signal, killSignal: "SIGKILL" as const }
        : {}),
    });
    return stdout;
  } catch (error: unknown) {
    const exitCode =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : undefined;
    throw createBoundaryFaultError({
      faultCode: "process_error",
      resourceId,
      retryHint,
      exitCode,
    });
  }
}

/**
 * Verifies that worker UID `10001:10001` can create, write, and delete a
 * disposable file inside `/app` of `containerId` before scored dispatch.
 *
 * @param containerId Target task container ID.
 */
export async function verifyWorkerAppWritable(
  containerId: string,
): Promise<void> {
  const probeFileName = `.magpie-preflight-${randomBytes(8).toString("hex")}`;
  await _execDockerSafe(
    buildWorkerAppWritePreflightArgv(containerId, probeFileName),
    "docker:app-preflight",
    "Ensure task container /app is writable by UID 10001 and retry.",
  );
}

/**
 * Builds root control args creating a `0644` gate FIFO inside a root-owned
 * `0755` directory without `chown` (safe under `cap_drop: ALL`).
 *
 * @param gateFifoPath Absolute path to the per-exec gate FIFO inside container.
 * @returns Command argv passed to `_execDockerControl`.
 */
export function buildGateFifoCreateArgs(gateFifoPath: string): string[] {
  return [
    "sh",
    "-c",
    'mkdir -p -m 0755 "$1" && chmod 0755 "$1" && mkfifo -m 0644 "$2" && chmod 0644 "$2"',
    "magpie-gate-mkfifo",
    dirname(gateFifoPath),
    gateFifoPath,
  ];
}

/**
 * Parses a complete newline-terminated worker PID line emitted on stderr by
 * the gated worker shell, returning `undefined` on partial chunked reads.
 *
 * @param stderrText Accumulated stderr buffer from the gated worker.
 * @returns Captured numeric PID string, or `undefined` if incomplete.
 */
export function parseWorkerPidFromStderr(
  stderrText: string,
): string | undefined {
  const match = WORKER_PID_RE.exec(stderrText);
  return match === null ? undefined : match[1];
}

/**
 * Builds the `docker exec -u 10001:10001` argv to terminate a gated worker PID
 * inside the container if cgroup attachment fails (matching worker UID avoids
 * `CAP_KILL` under `cap_drop: ALL`).
 *
 * @param containerId Target task container ID.
 * @param pid Captured container-side worker PID.
 * @returns Direct `docker` argv array (no host shell).
 */
export function buildAttachErrorWorkerKillArgv(
  containerId: string,
  pid: string,
): string[] {
  _assertValidContainerId(containerId);
  if (!/^[0-9]+$/.test(pid)) {
    throw new Error(`Invalid container worker PID: ${pid}`);
  }
  return [
    "exec",
    "-u",
    WORKER_UID_GID,
    containerId,
    "sh",
    "-c",
    'kill -9 "$1" 2>/dev/null || test ! -e "/proc/$1"',
    "magpie-gate-kill",
    pid,
  ];
}

/**
 * Builds the `docker exec -u 10001:10001` fallback kill argv for terminating
 * worker PIDs from `cgroup.procs` when `cgroup.kill` is unavailable, avoiding
 * `CAP_KILL` under `cap_drop: ["ALL"]`.
 *
 * @param containerId Target task container ID.
 * @param pids Non-empty list of numeric container-side worker PIDs.
 * @returns Direct `docker` argv array (no host shell).
 */
export function buildCgroupFallbackWorkerKillArgv(
  containerId: string,
  pids: readonly string[],
): string[] {
  _assertValidContainerId(containerId);
  if (
    pids.length === 0 ||
    pids.some((pid) => {
      return !/^[0-9]+$/.test(pid);
    })
  ) {
    throw new Error("Fallback cgroup kill requires non-empty numeric PIDs.");
  }
  return [
    "exec",
    "-u",
    WORKER_UID_GID,
    containerId,
    "sh",
    "-c",
    'for p in "$@"; do kill -9 "$p" 2>/dev/null || true; done',
    "magpie-cgroup-fallback-kill",
    ...pids,
  ];
}

/**
 * Builds the `docker exec -u 0` argv to unlink a root-owned per-exec gate FIFO
 * inside the container if cgroup attachment fails.
 *
 * @param containerId Target task container ID.
 * @param gateFifoPath Per-exec gate FIFO path to unlink.
 * @returns Direct `docker` argv array (no host shell).
 */
export function buildAttachErrorFifoCleanupArgv(
  containerId: string,
  gateFifoPath: string,
): string[] {
  return buildDockerControlArgv(containerId, [
    "sh",
    "-c",
    'rm -f "$1"',
    "magpie-gate-unlink",
    gateFifoPath,
  ]);
}

/** Validates and formats allowlisted `KEY=VALUE` pairs for `env -i`. */
function _buildSterileEnvAssignments(
  env: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(env).map(([key, value]) => {
    if (!ENV_KEY_RE.test(key) || value.includes("\0")) {
      throw new Error(`Invalid sterile worker env entry: ${key}`);
    }
    return `${key}=${value}`;
  });
}

/** Validates that worker argv begins with an absolute executable path. */
function _assertAbsoluteWorkerExecutable(argv: readonly string[]): void {
  const executable = argv[0];
  if (
    executable === undefined ||
    !executable.startsWith("/") ||
    executable.includes("\0")
  ) {
    throw new Error(
      "Worker exec argv[0] must be a non-empty absolute executable path.",
    );
  }
  if (executable.includes("=")) {
    throw new Error(
      "Worker exec executable path must not contain '=' characters.",
    );
  }
}

/**
 * Builds the `docker exec -i -u 10001:10001` argv array for launching an
 * unprivileged worker gated on a root-owned FIFO so UID 10001 never owns or
 * writes to `cgroup.procs`. Uses `/usr/bin/env -i` before both the gate shell
 * and the final `exec` handoff so inherited container variables never reach
 * the wrapper at startup.
 *
 * @param options Container ID, cwd, sterile env, gate FIFO path, and arm argv.
 * @returns Direct `docker` argv array.
 */
export function buildWorkerExecArgv(
  options: Readonly<BuildWorkerExecArgvOptions>,
): string[] {
  _assertValidContainerId(options.containerId);
  _assertAbsoluteWorkerExecutable(options.argv);
  const envAssignments = _buildSterileEnvAssignments(options.env);
  return [
    "exec",
    "-i",
    "-u",
    WORKER_UID_GID,
    "-w",
    options.cwd,
    options.containerId,
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    "/bin/sh",
    "-c",
    'printf "__MAGPIE_WORKER_PID__%d\\n" "$$" >&2; read gate < "$1" || exit 125; [ "$gate" = "go" ] || exit 125; shift; exec /usr/bin/env -i "$@"',
    "magpie-worker-gate",
    options.gateFifoPath,
    ...envAssignments,
    ...options.argv,
  ];
}

/** Validates security options, read-only workspace mount, and UID tmpfs on task. */
function _assertSafeComposeTask(
  task: Readonly<RuntimeComposeSpec["services"]["task"]>,
): void {
  if (!task.cap_drop.includes("ALL")) {
    throw new Error("runtime/compose.yaml task must drop ALL capabilities.");
  }
  const hasNoNewPrivs = task.security_opt.some((opt) => {
    return opt === "no-new-privileges:true" || opt === "no-new-privileges";
  });
  if (!hasNoNewPrivs) {
    throw new Error("runtime/compose.yaml task must set no-new-privileges.");
  }
  const workspaceMount = task.volumes.find((vol) => {
    return vol.target === "/opt/m2/workspace";
  });
  if (workspaceMount?.read_only !== true) {
    throw new Error("runtime/compose.yaml must mount /opt/m2/workspace :ro.");
  }
  const homeTmpfs = task.tmpfs.find((entry) => {
    return entry.startsWith("/run/m2/home:");
  });
  if (
    homeTmpfs === undefined ||
    !homeTmpfs.includes("uid=10001") ||
    !homeTmpfs.includes("gid=10001")
  ) {
    throw new Error(
      "runtime/compose.yaml must mount /run/m2/home tmpfs with uid=10001,gid=10001.",
    );
  }
}

/**
 * Loads and validates `evals/magpie/runtime/compose.yaml` without following
 * symlinks, checking UID separation, isolation flags, and read-only mounts.
 *
 * @param root Optional repository root.
 * @returns Validated `RuntimeComposeSpec`.
 */
export async function loadRuntimeCompose(
  root = DEFAULT_REPO_ROOT,
): Promise<RuntimeComposeSpec> {
  const realRoot = await realpath(root);
  const composePath = join(
    realRoot,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  const stats = await lstat(composePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("runtime/compose.yaml must be a regular non-symlink file.");
  }
  if ((await realpath(composePath)) !== composePath) {
    throw new Error("runtime/compose.yaml must not traverse symlinks.");
  }
  const parsed = RUNTIME_COMPOSE_SCHEMA.parse(
    parseYaml(await readFile(composePath, "utf8")),
  );
  _assertSafeComposeTask(parsed.services.task);
  return parsed;
}

/** Isolation profile enforced by `assertContainerIsolation`. */
export type ContainerIsolationProfile = "inner" | "harbor-main";

/** Returns the first mount violating profile destinations or source rules. */
function _findDisallowedMount(
  mounts: readonly ContainerMount[],
  profile: ContainerIsolationProfile,
): ContainerMount | undefined {
  const allowedDestinations =
    profile === "inner"
      ? ALLOWED_INNER_MOUNT_DESTINATIONS
      : ALLOWED_HARBOR_MAIN_MOUNT_DESTINATIONS;
  return mounts.find((mount) => {
    if (!allowedDestinations.has(mount.destination)) {
      return true;
    }
    return FORBIDDEN_MOUNT_SOURCE_PATTERNS.some((pattern) => {
      return pattern.test(mount.source);
    });
  });
}

/** Checks that every container mount obeys the read-only and no-host-leak policy. */
function _assertSafeContainerMounts(
  mounts: readonly ContainerMount[],
  profile: ContainerIsolationProfile,
): void {
  const workspace = mounts.find((mount) => {
    return mount.destination === "/opt/m2/workspace";
  });
  if (workspace === undefined || !workspace.readOnly) {
    throw new Error(
      "Task container must mount /opt/m2/workspace read-only before dispatch.",
    );
  }
  const nodeBin = mounts.find((mount) => {
    return mount.destination === "/opt/m2/bin";
  });
  if (nodeBin !== undefined && !nodeBin.readOnly) {
    throw new Error("Task container must mount /opt/m2/bin read-only.");
  }
  if (
    profile === "inner" &&
    !mounts.some((mount) => {
      return mount.destination === "/run/m2/relay";
    })
  ) {
    throw new Error("Task container must mount per-slot /run/m2/relay volume.");
  }
  const disallowed = _findDisallowedMount(mounts, profile);
  if (disallowed !== undefined) {
    throw new Error(
      `Task container contains disallowed mount at ${disallowed.destination}.`,
    );
  }
}

const DOCKER_CLI_PLUGIN_SCHEMA = z.looseObject({
  Name: z.string(),
  Path: z.string().min(1),
});

const DOCKER_CLI_PLUGINS_SCHEMA = z.array(DOCKER_CLI_PLUGIN_SCHEMA).nullable();

/** Options for resolving the active host `DOCKER_HOST` endpoint. */
export type ResolveDockerHostOptions = {
  explicit?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inspectContextHost?: () => Promise<string | undefined>;
};

/** Options for resolving the host `docker-compose` CLI plugin binary path. */
export type ResolveDockerComposePluginPathOptions = {
  explicit?: string;
  inspectPluginsJson?: () => Promise<string | undefined>;
};

/** Options for resolving the host uv-managed Python directory. */
export type ResolveUvPythonInstallDirOptions = {
  explicit?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inspectUvPythonDir?: () => Promise<string | undefined>;
};

/** Returns true iff `value` is a clean absolute path (no NUL/CR/LF/`..`). */
function _isSafeAbsoluteHostPath(value: string): boolean {
  if (
    value === "" ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n") ||
    !isAbsolute(value)
  ) {
    return false;
  }
  return !value.split(/[/\\]/).includes("..");
}

/** Validates a host absolute directory path string, returning it trimmed. */
function _validateHostDirPath(
  value: string,
  label: string,
  source: string,
): string {
  const trimmed = value.trim();
  if (!_isSafeAbsoluteHostPath(trimmed)) {
    throw new Error(`Invalid ${label} from ${source}.`);
  }
  return trimmed;
}

/** Asserts `dirPath` is an existing canonical non-symlink directory. */
async function _assertCanonicalHostDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (!_isSafeAbsoluteHostPath(dirPath)) {
    throw new Error(`${label} must be a non-empty canonical directory path.`);
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return canonical;
}

/** Creates or verifies a private `0o700` non-symlink directory. */
async function _ensurePrivateNonSymlinkDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as { code?: unknown })?.code !== "EEXIST") {
      throw error;
    }
  });
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory at ${dirPath}.`);
  }
  await chmod(dirPath, 0o700);
}

/** Validates and canonicalizes a `docker-compose` plugin path to a file. */
async function _resolveCanonicalPluginPath(
  value: string,
  source: string,
): Promise<string> {
  const trimmed = value.trim();
  if (!_isSafeAbsoluteHostPath(trimmed)) {
    throw new Error(`Invalid dockerComposePluginPath from ${source}.`);
  }
  try {
    const canonical = await realpath(trimmed);
    const stats = await stat(canonical);
    if (!stats.isFile()) {
      throw new Error(`dockerComposePluginPath from ${source} is not a file.`);
    }
    return canonical;
  } catch (error: unknown) {
    throw new Error(`Invalid dockerComposePluginPath from ${source}.`, {
      cause: error,
    });
  }
}

/** Queries Docker CLI client plugin metadata without exposing auth config. */
async function _inspectDockerClientPluginsJson(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["info", "--format", "{{json .ClientInfo.Plugins}}"],
      { timeout: 5_000 },
    );
    return stdout;
  } catch {
    return undefined;
  }
}

/** Queries host `uv python dir` without forwarding credentials or configs. */
async function _inspectUvPythonDir(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("uv", ["python", "dir"], {
      timeout: 5_000,
    });
    const trimmed = stdout.trim();
    return _isSafeAbsoluteHostPath(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Validates a `DOCKER_HOST` URI string, returning it trimmed or throwing. */
function _validateDockerHost(value: string, source: string): string {
  const trimmed = value.trim();
  if (!DOCKER_HOST_RE.test(trimmed)) {
    throw new Error(`Invalid DOCKER_HOST from ${source}.`);
  }
  return trimmed;
}

/** Queries the active Docker context endpoint without exposing auth config. */
async function _inspectActiveDockerContextHost(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      { timeout: 5_000 },
    );
    const trimmed = stdout.trim();
    return trimmed !== "" && DOCKER_HOST_RE.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds a controlled host tool `PATH` containing the active Node binary
 * directory plus standard host binary locations (never container-only
 * `/opt/m2/bin` and never inheriting arbitrary ambient user `PATH`).
 *
 * @param execPath Node executable path (defaults to `process.execPath`).
 * @returns Colon-delimited host tool `PATH` string.
 */
export function buildDefaultHostToolPath(
  execPath: string = process.execPath,
): string {
  return [...new Set([dirname(execPath), ...STANDARD_HOST_TOOL_DIRS])].join(
    ":",
  );
}

/**
 * Resolves a host `DOCKER_HOST` endpoint from an explicit override, ambient
 * `DOCKER_HOST`, or the active Docker context (such as Colima) without
 * forwarding `DOCKER_CONFIG` or Docker registry credentials.
 *
 * @param options Optional explicit override, env map, or context inspector.
 * @returns Validated `DOCKER_HOST` URI, or `undefined` when unavailable.
 */
export async function resolveDockerHost(
  options: Readonly<ResolveDockerHostOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _validateDockerHost(options.explicit, "explicit option");
  }
  const envHost = (options.env ?? process.env).DOCKER_HOST?.trim();
  if (envHost !== undefined && envHost !== "") {
    return _validateDockerHost(envHost, "DOCKER_HOST");
  }
  const inspect = options.inspectContextHost ?? _inspectActiveDockerContextHost;
  const inspected = await inspect();
  if (inspected === undefined || inspected.trim() === "") {
    return undefined;
  }
  return _validateDockerHost(inspected, "docker context inspect");
}

/**
 * Extracts the raw `Path` of the `"compose"` CLI plugin from
 * `docker info --format '{{json .ClientInfo.Plugins}}'` stdout.
 *
 * @param stdout Raw JSON stdout from `docker info`.
 * @returns Plugin path string, or `undefined` when absent or invalid.
 */
export function parseDockerComposePluginPathJson(
  stdout: string,
): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const parsed = DOCKER_CLI_PLUGINS_SCHEMA.safeParse(raw);
  if (!parsed.success || parsed.data === null) {
    return undefined;
  }
  const compose = parsed.data.find((plugin) => {
    return plugin.Name === "compose";
  });
  const trimmed = compose?.Path.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/**
 * Resolves the canonical `docker-compose` CLI plugin binary path from an
 * explicit override or `docker info --format '{{json .ClientInfo.Plugins}}'`
 * (via `realpath`), exposing only the single plugin binary and zero config.
 *
 * @param options Optional explicit plugin path or plugins JSON inspector.
 * @returns Canonical plugin binary path, or `undefined` when unavailable.
 */
export async function resolveDockerComposePluginPath(
  options: Readonly<ResolveDockerComposePluginPathOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _resolveCanonicalPluginPath(options.explicit, "explicit option");
  }
  const inspect = options.inspectPluginsJson ?? _inspectDockerClientPluginsJson;
  const rawJson = await inspect();
  if (rawJson === undefined) {
    return undefined;
  }
  const candidate = parseDockerComposePluginPathJson(rawJson);
  if (candidate === undefined) {
    return undefined;
  }
  try {
    return await _resolveCanonicalPluginPath(candidate, "docker info");
  } catch {
    return undefined;
  }
}

/**
 * Links ONLY the single resolved `docker-compose` CLI plugin binary into
 * `<emptyHome>/.docker/cli-plugins/docker-compose` inside `0o700` dirs with
 * zero `config.json`, auths, credsStore, or `DOCKER_CONFIG`.
 *
 * @param emptyHome Canonical private temporary HOME directory.
 * @param pluginPath Absolute path to the `docker-compose` plugin binary.
 * @returns Path to the created `docker-compose` symlink.
 */
export async function linkDockerComposePlugin(
  emptyHome: string,
  pluginPath: string,
): Promise<string> {
  const canonicalHome = await _assertCanonicalHostDir(emptyHome, "emptyHome");
  const canonicalPlugin = await _resolveCanonicalPluginPath(
    pluginPath,
    "dockerComposePluginPath",
  );
  const dockerDir = join(canonicalHome, ".docker");
  const pluginsDir = join(dockerDir, "cli-plugins");
  await _ensurePrivateNonSymlinkDir(dockerDir);
  await _ensurePrivateNonSymlinkDir(pluginsDir);
  const linkPath = join(pluginsDir, "docker-compose");
  await symlink(canonicalPlugin, linkPath);
  return linkPath;
}

/** Options for resolving the Docker-mountable temporary parent directory. */
export type ResolveDockerMountTempRootOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  osTmpDir?: string;
};

/** Resolves the real user home directory even when `HOME` is overridden to sterile scratch. */
function _resolveRealUserHome(): string {
  try {
    const pwHome = userInfo().homedir;
    if (pwHome !== "") {
      return pwHome;
    }
  } catch {
    // Fall back to os.homedir() if passwd lookup is unavailable.
  }
  return homedir();
}

/**
 * Resolves a host temp parent directory guaranteed to be bind-mountable by
 * Docker: on macOS (`darwin`), Colima mounts `$HOME` rather than `/var/folders`
 * or `/tmp`, so temporary Docker bind-mount directories live under
 * `~/.cache/avandar-magpie-docker-tmp`. Uses `os.userInfo().homedir` so sterile
 * `HOME` overrides in native tool children still resolve under `/Users/<user>`.
 * On Linux, `os.tmpdir()` is used.
 *
 * @param options Optional platform/home/tmpdir overrides for testing.
 * @returns Absolute parent directory path for Docker bind-mount temp dirs.
 */
export function resolveDockerMountTempRoot(
  options: Readonly<ResolveDockerMountTempRootOptions> = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return join(
      options.home ?? _resolveRealUserHome(),
      ".cache",
      "avandar-magpie-docker-tmp",
    );
  }
  return options.osTmpDir ?? tmpdir();
}

/**
 * Creates a canonical, non-symlink temporary directory (`0o755`) under a
 * Docker-mountable parent directory (`0o700` when created under `~/.cache`
 * on macOS) so container UID 10001 can read mounted trees under Colima.
 *
 * @param prefix Leaf directory prefix passed to `mkdtemp`.
 * @param options Optional explicit `baseDir` override for tests.
 * @returns Canonical path to the newly created temporary directory.
 */
export async function createDockerMountTempDir(
  prefix: string,
  options: Readonly<{ baseDir?: string }> = {},
): Promise<string> {
  const baseDir = options.baseDir ?? resolveDockerMountTempRoot();
  const usePrivateBase =
    options.baseDir !== undefined || process.platform === "darwin";
  if (usePrivateBase) {
    await mkdir(dirname(baseDir), { recursive: true });
    await _ensurePrivateNonSymlinkDir(baseDir);
  }
  const canonicalBase = await _assertCanonicalHostDir(
    baseDir,
    "docker mount temp base",
  );
  const created = await realpath(await mkdtemp(join(canonicalBase, prefix)));
  await chmod(created, 0o755);
  return created;
}

/**
 * Resolves the host uv-managed Python directory from an explicit override,
 * `UV_PYTHON_INSTALL_DIR`, or `uv python dir`, exposing only interpreter
 * binaries and zero host credentials or uv configuration.
 *
 * @param options Optional explicit override, env map, or `uv python dir` probe.
 * @returns Validated absolute directory path, or `undefined` when unavailable.
 */
export async function resolveUvPythonInstallDir(
  options: Readonly<ResolveUvPythonInstallDirOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _validateHostDirPath(
      options.explicit,
      "UV_PYTHON_INSTALL_DIR",
      "explicit option",
    );
  }
  const envDir = (options.env ?? process.env).UV_PYTHON_INSTALL_DIR?.trim();
  if (envDir !== undefined && envDir !== "") {
    return _validateHostDirPath(
      envDir,
      "UV_PYTHON_INSTALL_DIR",
      "UV_PYTHON_INSTALL_DIR",
    );
  }
  const inspect = options.inspectUvPythonDir ?? _inspectUvPythonDir;
  const inspected = await inspect();
  if (inspected === undefined || inspected.trim() === "") {
    return undefined;
  }
  return _validateHostDirPath(
    inspected,
    "UV_PYTHON_INSTALL_DIR",
    "uv python dir",
  );
}

/** Checks profile user/capability constraints (no added caps in any profile). */
function _assertProfileUserAndCaps(
  inspection: Readonly<ContainerInspection>,
  profile: ContainerIsolationProfile,
): void {
  if (WORKER_USER_RE.test(inspection.user)) {
    throw new Error(
      `Task container identity must be distinct from worker UID ${WORKER_UID_GID}.`,
    );
  }
  if (inspection.capAdd.length > 0) {
    throw new Error("Task container must not add Linux capabilities.");
  }
  if (profile === "harbor-main") {
    return;
  }
  if (inspection.user === "" || ROOT_USER_RE.test(inspection.user)) {
    throw new Error(
      `Task container must run as an unprivileged non-root user, got '${inspection.user}'.`,
    );
  }
  if (!inspection.capDrop.includes("ALL")) {
    throw new Error("Task container must drop ALL capabilities and add none.");
  }
}

/**
 * Verifies effective container isolation (network none, non-worker identity,
 * unprivileged, no-new-privileges, safe mounts, optional image digest) before
 * dispatch. Inner profile also enforces non-root user, dropped caps, and relay
 * mount; `harbor-main` allows Harbor's default verifier user while a separate
 * `10002:10002` `forwarder` sidecar owns `/run/m2/relay`.
 *
 * @param inspection Inspected container configuration.
 * @param expectedImageDigest Optional pinned `sha256:...` image digest.
 * @param options Optional isolation profile (defaults to `"inner"`).
 */
export function assertContainerIsolation(
  inspection: Readonly<ContainerInspection>,
  expectedImageDigest?: string,
  options?: Readonly<{ profile?: ContainerIsolationProfile }>,
): void {
  const profile = options?.profile ?? "inner";
  if (inspection.networkMode !== "none") {
    throw new Error(
      `Task container network_mode must be 'none', got '${inspection.networkMode}'.`,
    );
  }
  _assertProfileUserAndCaps(inspection, profile);
  if (inspection.privileged) {
    throw new Error("Task container must not run privileged.");
  }
  const hasNoNewPrivs = inspection.securityOpt.some((opt) => {
    return opt === "no-new-privileges:true" || opt === "no-new-privileges";
  });
  if (!hasNoNewPrivs) {
    throw new Error("Task container must enforce no-new-privileges.");
  }
  if (
    expectedImageDigest !== undefined &&
    inspection.imageDigest !== expectedImageDigest
  ) {
    throw new Error(
      "Task container image digest drifted from pinned manifest.",
    );
  }
  _assertSafeContainerMounts(inspection.mounts, profile);
}

/** Inspects a live Docker container using `docker inspect` (no shell). */
async function _inspectLiveContainer(
  containerId: string,
): Promise<ContainerInspection> {
  _assertValidContainerId(containerId);
  const stdout = await _execDockerSafe(
    ["inspect", "--format", "{{json .}}", containerId],
    "docker:container-inspect",
    "Verify Docker daemon and target container availability, then retry.",
  );
  const raw = DOCKER_INSPECT_RAW_SCHEMA.parse(JSON.parse(stdout));
  return {
    id: raw.Id,
    imageDigest: raw.Image,
    networkMode: raw.HostConfig.NetworkMode,
    user: raw.Config.User,
    privileged: raw.HostConfig.Privileged,
    capDrop: raw.HostConfig.CapDrop ?? [],
    capAdd: raw.HostConfig.CapAdd ?? [],
    securityOpt: raw.HostConfig.SecurityOpt ?? [],
    mounts: raw.Mounts.map((mount) => {
      return {
        source: mount.Source !== "" ? mount.Source : (mount.Name ?? ""),
        destination: mount.Destination,
        readOnly: !mount.RW,
      };
    }),
  };
}

/** Runs `docker exec -u 0` for root cgroup control without invoking a host shell. */
async function _execDockerControl(
  containerId: string,
  args: readonly string[],
  execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
): Promise<string> {
  return _execDockerSafe(
    buildDockerControlArgv(containerId, args),
    "docker:control",
    "Verify Docker container cgroup control access and retry.",
    execOptions,
  );
}

/** Polls worker `cgroup.procs` until empty or deadline expires. */
async function _pollCgroupEmpty(
  readProcs: () => Promise<string>,
  deadlineMs: number,
): Promise<boolean> {
  const procs = (await readProcs()).trim();
  if (procs === "") {
    return true;
  }
  if (Date.now() >= deadlineMs) {
    return false;
  }
  await new Promise((resolvePromise) => {
    setTimeout(resolvePromise, 25);
  });
  return _pollCgroupEmpty(readProcs, deadlineMs);
}

/** Runs one Colima host-side cgroup v2 op for `containerId` and `cgroupName`. */
async function _runColimaCgroupOp(options: {
  op: ColimaCgroupOp;
  containerId: string;
  cgroupName: string;
  dockerContext: string;
  containerPid?: string;
}): Promise<string> {
  const fullContainerId = await resolveFullContainerId(options.containerId);
  return execColimaCgroupCommand(
    buildColimaCgroupCommand({
      op: options.op,
      fullContainerId,
      cgroupName: options.cgroupName,
      containerPid: options.containerPid,
      dockerContext: options.dockerContext,
    }),
  );
}

/** Attaches a gated worker PID to its worker cgroup without opening its gate. */
async function _attachWorkerPidToCgroup(options: {
  containerId: string;
  cgroupName: string;
  pid: string;
}): Promise<void> {
  const dockerContext = await detectActiveDockerContext();
  if (resolveCgroupBackend({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: "attach",
      containerId: options.containerId,
      cgroupName: options.cgroupName,
      dockerContext,
      containerPid: options.pid,
    });
    return;
  }
  await _execDockerControl(options.containerId, [
    "sh",
    "-c",
    'printf "%s\\n" "$2" > "$1/cgroup.procs"',
    "magpie-cgroup-attach",
    `/sys/fs/cgroup/${options.cgroupName}`,
    options.pid,
  ]);
}

/** Releases a gated worker FIFO with bounded timeout and abort support. */
async function _openWorkerGateFifo(options: {
  containerId: string;
  gateFifoPath: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<void> {
  const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  await _execDockerControl(
    options.containerId,
    [
      "sh",
      "-c",
      'if command -v timeout >/dev/null 2>&1; then exec timeout -k 1 "$2" sh -c \'printf "go\\n" > "$1" && rm -f "$1"\' magpie-gate-write "$1"; else printf "go\\n" > "$1" && rm -f "$1"; fi',
      "magpie-gate-go",
      options.gateFifoPath,
      String(timeoutSeconds),
    ],
    { timeoutMs: options.timeoutMs, signal: options.signal },
  );
}

/** Attaches UTF-8 line-splitting stdout reader to a spawned worker process. */
function _attachStdoutLineReader(
  stdout: NodeJS.ReadableStream,
  onStdoutLine: (line: string) => void,
): () => void {
  let stdoutBuf = "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += decoder.decode(chunk, { stream: true });
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    lines.forEach((line) => {
      onStdoutLine(line);
    });
  });
  return () => {
    const tail = stdoutBuf + decoder.decode();
    if (tail.length > 0) {
      onStdoutLine(tail);
    }
  };
}

type GatedLifecycleState = {
  cancelled: boolean;
  launchUnconfirmed: boolean;
  cleanupConfirmed: boolean;
  cancelDeadlineMs?: number;
  gateAbortController: AbortController;
  workerPid?: string;
  child?: GatedWorkerSpawnHandle;
  placementPromise?: Promise<void>;
  cancelPromise?: Promise<boolean>;
};

/** Aborts the pending gate FIFO open controller idempotently. */
function _abortGateOpen(state: GatedLifecycleState, reason: string): void {
  if (!state.gateAbortController.signal.aborted) {
    state.gateAbortController.abort(new Error(reason));
  }
}

/** Awaits a promise settlement within `timeoutMs`, returning `false` on timeout. */
async function _awaitBoundedSettlement(
  promise: Promise<unknown> | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (promise === undefined) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => {
          return true;
        },
        () => {
          return true;
        },
      ),
      new Promise<boolean>((resolvePromise) => {
        timer = setTimeout(() => {
          resolvePromise(false);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Extracts a string errno code from `error` or its `cause`, if present. */
function _extractErrnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    return code;
  }
  if ("cause" in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (typeof cause === "object" && cause !== null) {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string") {
        return causeCode;
      }
    }
  }
  return undefined;
}

/** Returns true iff a cleanup rejection independently confirms target absence. */
function _isConfirmedAbsentCleanupError(
  kind: "unlink" | "kill",
  error: unknown,
): boolean {
  const code = _extractErrnoCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (kind === "unlink") {
    return code === "ENOENT" || /\bENOENT\b|no such file/i.test(message);
  }
  return code === "ESRCH" || /\bESRCH\b|no such process/i.test(message);
}

/** Runs one cleanup op, returning true only on success or confirmed absence. */
async function _runConfirmedCleanupTask(
  kind: "unlink" | "kill",
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (error: unknown) {
    return _isConfirmedAbsentCleanupError(kind, error);
  }
}

/** Starts FIFO unlink and optional worker-PID kill under shared execOptions. */
function _startCleanupTasks(options: {
  state: Readonly<GatedLifecycleState>;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  execOptions: Readonly<{ timeoutMs: number; signal: AbortSignal }>;
}): Array<Promise<boolean>> {
  const tasks: Array<Promise<boolean>> = [
    _runConfirmedCleanupTask("unlink", () => {
      return options.ops.unlinkGateFifo(
        options.containerId,
        options.gateFifoPath,
        options.execOptions,
      );
    }),
  ];
  const workerPid = options.state.workerPid;
  if (workerPid !== undefined) {
    tasks.push(
      _runConfirmedCleanupTask("kill", () => {
        return options.ops.killGatedWorkerPid(
          options.containerId,
          workerPid,
          options.execOptions,
        );
      }),
    );
  }
  return tasks;
}

/** Awaits boolean cleanup tasks under `timeoutMs`, reporting settlement and success. */
async function _awaitBoundedCleanupOutcome(
  tasks: ReadonlyArray<Promise<boolean>>,
  timeoutMs: number,
): Promise<{ settled: boolean; confirmed: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.all(tasks).then((outcomes) => {
        return { settled: true, confirmed: outcomes.every(Boolean) };
      }),
      new Promise<{ settled: boolean; confirmed: boolean }>(
        (resolvePromise) => {
          timer = setTimeout(() => {
            resolvePromise({ settled: false, confirmed: false });
          }, timeoutMs);
          timer.unref();
        },
      ),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Kills any gated worker PID, unlinks its FIFO, and kills the local child under one deadline. */
async function _cleanupCancelledOrFailedLaunch(options: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  deadlineMs: number;
}): Promise<boolean> {
  const { state, ops, containerId, gateFifoPath, deadlineMs } = options;
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  try {
    if (remainingMs === 0) {
      state.cleanupConfirmed = false;
      state.launchUnconfirmed = true;
      return false;
    }
    const cleanupAbort = new AbortController();
    const tasks = _startCleanupTasks({
      state,
      ops,
      containerId,
      gateFifoPath,
      execOptions: { timeoutMs: remainingMs, signal: cleanupAbort.signal },
    });
    const outcome = await _awaitBoundedCleanupOutcome(tasks, remainingMs);
    if (!outcome.settled) {
      cleanupAbort.abort(new Error("Gated launch cleanup timed out."));
    }
    if (!outcome.settled || !outcome.confirmed) {
      state.cleanupConfirmed = false;
      state.launchUnconfirmed = true;
      return false;
    }
    state.cleanupConfirmed = true;
    return true;
  } finally {
    state.child?.kill("SIGKILL");
  }
}

type RunWorkerPlacementOptions = {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  execOptions: Readonly<WorkerExecOptions>;
  gateFifoPath: string;
  pid: string;
  gateOpenTimeoutMs: number;
  gateJoinTimeoutMs: number;
};

/** Returns true iff launch cancellation or gate abort has already fired. */
function _isGatedLaunchStopped(state: Readonly<GatedLifecycleState>): boolean {
  return state.cancelled || state.gateAbortController.signal.aborted;
}

/** Places a gated PID into its cgroup and opens the gate only if uncancelled. */
async function _runWorkerPlacement(
  options: Readonly<RunWorkerPlacementOptions>,
): Promise<void> {
  const { state, ops, execOptions, gateFifoPath, pid } = options;
  const runCleanup = async (): Promise<void> => {
    await _cleanupCancelledOrFailedLaunch({
      state,
      ops,
      containerId: execOptions.containerId,
      gateFifoPath,
      deadlineMs:
        state.cancelDeadlineMs ?? Date.now() + options.gateJoinTimeoutMs,
    });
  };
  state.workerPid = pid;
  if (_isGatedLaunchStopped(state)) {
    await runCleanup();
    return;
  }
  try {
    await ops.attachWorkerPid({
      containerId: execOptions.containerId,
      cgroupName: execOptions.cgroupName,
      pid,
    });
    if (_isGatedLaunchStopped(state)) {
      await runCleanup();
      return;
    }
    await ops.openGateFifo({
      containerId: execOptions.containerId,
      gateFifoPath,
      signal: AbortSignal.any([
        state.gateAbortController.signal,
        AbortSignal.timeout(options.gateOpenTimeoutMs),
      ]),
      timeoutMs: options.gateOpenTimeoutMs,
    });
  } catch {
    await runCleanup();
  }
}

/** Watches gated stderr for worker PID and starts unified placement. */
function _watchGatedWorkerStderr(options: {
  stderr: NodeJS.ReadableStream;
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  execOptions: Readonly<WorkerExecOptions>;
  gateFifoPath: string;
  gateOpenTimeoutMs: number;
  gateJoinTimeoutMs: number;
}): void {
  let pidSeen = false;
  let buf = "";
  options.stderr.on("data", (chunk: Buffer) => {
    if (pidSeen) {
      return;
    }
    buf += chunk.toString("utf8");
    const pid = parseWorkerPidFromStderr(buf);
    if (pid === undefined) {
      return;
    }
    pidSeen = true;
    options.state.placementPromise = _runWorkerPlacement({
      state: options.state,
      ops: options.ops,
      execOptions: options.execOptions,
      gateFifoPath: options.gateFifoPath,
      pid,
      gateOpenTimeoutMs: options.gateOpenTimeoutMs,
      gateJoinTimeoutMs: options.gateJoinTimeoutMs,
    });
  });
}

/** Spawns the gated child, wires stdout/stderr/stdin, and awaits child close. */
function _spawnAndTrackGatedChild(options: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  execOptions: Readonly<WorkerExecOptions>;
  gateFifoPath: string;
  gateOpenTimeoutMs: number;
  gateJoinTimeoutMs: number;
}): Promise<{ exitCode: number | null; signal: WorkerExitSignal | null }> {
  const { state, ops, execOptions, gateFifoPath } = options;
  const child = ops.spawnGatedChild({
    containerId: execOptions.containerId,
    cwd: execOptions.cwd,
    env: execOptions.env,
    gateFifoPath,
    argv: execOptions.argv,
  });
  state.child = child;
  const flushStdout = _attachStdoutLineReader(
    child.stdout,
    execOptions.onStdoutLine,
  );
  _watchGatedWorkerStderr({
    stderr: child.stderr,
    state,
    ops,
    execOptions,
    gateFifoPath,
    gateOpenTimeoutMs: options.gateOpenTimeoutMs,
    gateJoinTimeoutMs: options.gateJoinTimeoutMs,
  });
  child.stdin.on("error", () => {});
  child.stdin.end(Buffer.from(execOptions.input));
  return new Promise((resolvePromise, reject) => {
    child.onceError((error) => {
      _abortGateOpen(state, "Gated worker child errored before gate opened.");
      reject(error);
    });
    child.onceClose((code, signal) => {
      _abortGateOpen(state, "Gated worker reader exited.");
      flushStdout();
      resolvePromise({ exitCode: code, signal: _normalizeSignal(signal) });
    });
  });
}

/** Spawns the live gated `docker exec` child handle. */
function _spawnLiveGatedDockerChild(
  argvOptions: Readonly<BuildWorkerExecArgvOptions>,
): GatedWorkerSpawnHandle {
  const child = spawn("docker", buildWorkerExecArgv(argvOptions), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    stdin: child.stdin,
    kill: (signal) => {
      child.kill(signal);
    },
    onceError: (cb) => {
      child.once("error", cb);
    },
    onceClose: (cb) => {
      child.once("close", cb);
    },
  };
}

/** Default production Docker/Colima operations for `startGatedWorkerLifecycle`. */
function _createDefaultGatedWorkerOps(): GatedWorkerLifecycleOps {
  return {
    createGateFifo: async (containerId, gateFifoPath) => {
      await _execDockerControl(
        containerId,
        buildGateFifoCreateArgs(gateFifoPath),
      );
    },
    spawnGatedChild: _spawnLiveGatedDockerChild,
    attachWorkerPid: _attachWorkerPidToCgroup,
    openGateFifo: _openWorkerGateFifo,
    killGatedWorkerPid: async (containerId, pid, execOptions) => {
      await _execDockerSafe(
        buildAttachErrorWorkerKillArgv(containerId, pid),
        "docker:gate-kill",
        "Verify Docker container availability and retry.",
        execOptions,
      );
    },
    unlinkGateFifo: async (containerId, gateFifoPath, execOptions) => {
      await _execDockerSafe(
        buildAttachErrorFifoCleanupArgv(containerId, gateFifoPath),
        "docker:gate-cleanup",
        "Verify Docker container availability and retry.",
        execOptions,
      );
    },
  };
}

/** Joins pending launch promises under one shared deadline, flagging timeout. */
async function _joinLaunchPromisesUntil(
  state: GatedLifecycleState,
  promises: ReadonlyArray<Promise<unknown> | undefined>,
  deadlineMs: number,
): Promise<boolean> {
  const pending = promises.filter((promise): promise is Promise<unknown> => {
    return promise !== undefined;
  });
  if (pending.length === 0) {
    return !state.launchUnconfirmed;
  }
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  const joined = await _awaitBoundedSettlement(
    Promise.allSettled(pending),
    remainingMs,
  );
  if (!joined) {
    state.launchUnconfirmed = true;
  }
  return !state.launchUnconfirmed;
}

/** Executes single-flight cancellation and cleanup under one bounded deadline. */
async function _executeBoundedCancelLaunch(input: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  fifoPromise: Promise<void>;
  gateJoinTimeoutMs: number;
}): Promise<boolean> {
  const {
    state,
    ops,
    containerId,
    gateFifoPath,
    fifoPromise,
    gateJoinTimeoutMs,
  } = input;
  const deadlineMs = state.cancelDeadlineMs ?? Date.now() + gateJoinTimeoutMs;
  await _joinLaunchPromisesUntil(
    state,
    [fifoPromise, state.placementPromise],
    deadlineMs,
  );
  const cleanupConfirmed = state.cleanupConfirmed
    ? true
    : await _cleanupCancelledOrFailedLaunch({
        state,
        ops,
        containerId,
        gateFifoPath,
        deadlineMs,
      });
  const finalJoined = await _joinLaunchPromisesUntil(
    state,
    [state.placementPromise],
    deadlineMs,
  );
  return cleanupConfirmed && finalJoined && !state.launchUnconfirmed;
}

/** Builds bounded `cancelLaunch` and `waitLaunchSettled` joining continuations. */
function _createGatedLifecycleControls(input: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  fifoPromise: Promise<void>;
  gateJoinTimeoutMs: number;
}): Pick<WorkerExecHandle, "cancelLaunch" | "waitLaunchSettled"> {
  return {
    cancelLaunch: () => {
      if (input.state.cancelPromise === undefined) {
        input.state.cancelled = true;
        input.state.cancelDeadlineMs = Date.now() + input.gateJoinTimeoutMs;
        _abortGateOpen(input.state, "Gated worker launch cancelled.");
        input.state.cancelPromise = _executeBoundedCancelLaunch(input);
      }
      return input.state.cancelPromise;
    },
    waitLaunchSettled: () => {
      return _joinLaunchPromisesUntil(
        input.state,
        [
          input.fifoPromise,
          input.state.placementPromise,
          input.state.cancelPromise,
        ],
        Date.now() + input.gateJoinTimeoutMs,
      );
    },
  };
}

/**
 * Unifies FIFO setup, gated worker spawn, cgroup attachment, bounded/cancellable
 * gate open, and cancellation into one lifecycle. Prevents a cancelled launch
 * from spawning or opening its gate, aborts FIFO open if the reader disappears,
 * and surfaces `false` from `cancelLaunch`/`waitLaunchSettled` if a pending
 * writer or cleanup operation cannot complete within one bounded deadline.
 *
 * @param options Worker exec contract.
 * @param ops Optional injectable lifecycle operations (defaults to live Docker).
 * @param config Optional bounded gate-open and join timeouts.
 * @returns `WorkerExecHandle` with `exitPromise`, `cancelLaunch`, and `waitLaunchSettled`.
 */
export function startGatedWorkerLifecycle(
  options: Readonly<WorkerExecOptions>,
  ops: Readonly<GatedWorkerLifecycleOps> = _createDefaultGatedWorkerOps(),
  config: Readonly<GatedWorkerLifecycleConfig> = {},
): WorkerExecHandle {
  _assertValidContainerId(options.containerId);
  _assertValidCgroupName(options.cgroupName);
  const gateOpenTimeoutMs =
    config.gateOpenTimeoutMs ?? DEFAULT_GATE_OPEN_TIMEOUT_MS;
  const gateJoinTimeoutMs =
    config.gateJoinTimeoutMs ??
    (config.gateOpenTimeoutMs !== undefined
      ? config.gateOpenTimeoutMs
      : DEFAULT_GATE_JOIN_TIMEOUT_MS);
  const gateFifoPath = `${GATE_FIFO_DIR}/gate-${randomBytes(8).toString("hex")}`;
  const state: GatedLifecycleState = {
    cancelled: false,
    launchUnconfirmed: false,
    cleanupConfirmed: false,
    gateAbortController: new AbortController(),
  };
  const fifoPromise = ops.createGateFifo(options.containerId, gateFifoPath);
  const exitPromise = fifoPromise.then(async () => {
    if (state.cancelled) {
      await _cleanupCancelledOrFailedLaunch({
        state,
        ops,
        containerId: options.containerId,
        gateFifoPath,
        deadlineMs: state.cancelDeadlineMs ?? Date.now() + gateJoinTimeoutMs,
      });
      return { exitCode: null, signal: "SIGKILL" as const };
    }
    return _spawnAndTrackGatedChild({
      state,
      ops,
      execOptions: options,
      gateFifoPath,
      gateOpenTimeoutMs,
      gateJoinTimeoutMs,
    });
  });
  return {
    exitPromise,
    ..._createGatedLifecycleControls({
      state,
      ops,
      containerId: options.containerId,
      gateFifoPath,
      fifoPromise,
      gateJoinTimeoutMs,
    }),
  };
}

/** Spawns the unprivileged worker gated on root-owned cgroup placement. */
function _execLiveWorker(
  options: Readonly<WorkerExecOptions>,
): WorkerExecHandle {
  return startGatedWorkerLifecycle(options);
}

/** Verifies root owns the delegated worker cgroup and UID 10001 cannot write it. */
async function _verifyLiveCgroup(
  containerId: string,
  cgroupName: string,
): Promise<void> {
  _assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (resolveCgroupBackend({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: "verify",
      containerId,
      cgroupName,
      dockerContext,
    });
    return;
  }
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  await _execDockerControl(containerId, [
    "sh",
    "-c",
    'mkdir -p "$1" && chown 0:0 "$1" && chmod 0755 "$1" && chmod 0644 "$1/cgroup.procs" "$1/cgroup.freeze" && test -w "$1/cgroup.freeze" -a -r "$1/cgroup.procs"',
    "magpie-cgroup-verify",
    cgroupPath,
  ]);
}

/** Writes `"1"` or `"0"` to the root-owned worker cgroup's `cgroup.freeze`. */
async function _setLiveCgroupFreeze(
  containerId: string,
  cgroupName: string,
  value: "0" | "1",
): Promise<void> {
  _assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (resolveCgroupBackend({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: value === "1" ? "freeze" : "unfreeze",
      containerId,
      cgroupName,
      dockerContext,
    });
    return;
  }
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  await _execDockerControl(containerId, [
    "sh",
    "-c",
    'printf "%s\\n" "$2" > "$1/cgroup.freeze"',
    "magpie-freeze",
    cgroupPath,
    value,
  ]);
}

/** Kills and polls an in-container writable cgroup v2 leaf. */
async function _killInContainerCgroup(
  containerId: string,
  cgroupName: string,
  timeoutMs: number,
): Promise<KillCgroupResult> {
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  const output = await _execDockerControl(containerId, [
    "sh",
    "-c",
    'if [ -w "$1/cgroup.kill" ]; then printf "1\\n" > "$1/cgroup.kill"; else printf "__MAGPIE_FALLBACK_KILL__\\n"; cat "$1/cgroup.procs" 2>/dev/null || true; fi',
    "magpie-kill",
    cgroupPath,
  ]);
  if (output.startsWith("__MAGPIE_FALLBACK_KILL__")) {
    const pids = output.split(/\s+/).filter((token) => {
      return /^[0-9]+$/.test(token);
    });
    if (pids.length > 0) {
      await execFileAsync(
        "docker",
        buildCgroupFallbackWorkerKillArgv(containerId, pids),
      ).catch(() => {});
    }
  }
  const confirmed = await _pollCgroupEmpty(() => {
    return _execDockerControl(containerId, [
      "cat",
      `${cgroupPath}/cgroup.procs`,
    ]);
  }, Date.now() + timeoutMs);
  return { confirmed };
}

/** Kills all processes in the root-owned worker cgroup and polls until empty. */
async function _killLiveCgroup(
  containerId: string,
  cgroupName: string,
  timeoutMs: number,
): Promise<KillCgroupResult> {
  _assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (resolveCgroupBackend({ dockerContext }) !== "colima-host") {
    return _killInContainerCgroup(containerId, cgroupName, timeoutMs);
  }
  await _runColimaCgroupOp({
    op: "kill",
    containerId,
    cgroupName,
    dockerContext,
  });
  const confirmed = await _pollCgroupEmpty(() => {
    return _runColimaCgroupOp({
      op: "read-procs",
      containerId,
      cgroupName,
      dockerContext,
    });
  }, Date.now() + timeoutMs);
  return { confirmed };
}

/**
 * Creates the production Docker + cgroup v2 `SupervisorDockerDriver` that
 * supervises the root-owned worker cgroup separately from PID 1 and forwarder.
 *
 * @returns Production `SupervisorDockerDriver`.
 */
export function createDockerDriver(): SupervisorDockerDriver {
  return {
    inspectContainer: _inspectLiveContainer,
    verifyWorkerCgroup: _verifyLiveCgroup,
    execInWorkerCgroup: _execLiveWorker,
    freezeWorkerCgroup: (containerId, cgroupName) => {
      return _setLiveCgroupFreeze(containerId, cgroupName, "1");
    },
    killWorkerCgroup: _killLiveCgroup,
    unfreezeWorkerCgroup: (containerId, cgroupName) => {
      return _setLiveCgroupFreeze(containerId, cgroupName, "0");
    },
  };
}
