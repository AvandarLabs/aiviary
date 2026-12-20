import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { EVAL_CWD } from "../barePi/barePi.ts";
import { createBoundaryFaultError } from "./cgroup.ts";
import { assertValidContainerId, WORKER_UID_GID } from "./dockerTypes.ts";
import type { BuildWorkerExecArgvOptions } from "./dockerTypes.ts";

const execFileAsync = promisify(execFile);

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROBE_FILE_NAME_RE = /^\.[A-Za-z0-9._-]{4,64}$/;
const WORKER_PID_RE = /__MAGPIE_WORKER_PID__([0-9]+)\r?\n/;

/** Runs one `docker` command and maps failures to sanitized boundary faults. */
export async function execDockerSafe(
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
  assertValidContainerId(containerId);
  return ["exec", "-u", "0", containerId, ...args];
}

/** Runs `docker exec -u 0` for root cgroup control without a host shell. */
export async function execDockerControl(
  containerId: string,
  args: readonly string[],
  execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
): Promise<string> {
  return execDockerSafe(
    buildDockerControlArgv(containerId, args),
    "docker:control",
    "Verify Docker container cgroup control access and retry.",
    execOptions,
  );
}

/**
 * Builds root control args provisioning `/app` non-recursively for worker UID
 * `10001:10001` (`mode 0755`) while preserving existing input files and modes.
 *
 * @returns Command argv passed to `execDockerControl`.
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
  assertValidContainerId(containerId);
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
  await execDockerSafe(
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
 * @returns Command argv passed to `execDockerControl`.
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
  assertValidContainerId(containerId);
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
  assertValidContainerId(containerId);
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
  assertValidContainerId(options.containerId);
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
