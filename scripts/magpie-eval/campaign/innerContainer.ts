import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { EVAL_CWD, EVAL_NODE_PATH } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import type { Campaign } from "../evidence/schemas.ts";
import type { Fixture, TreeEntryDigest } from "../fixtures/fixtures.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  buildDefaultHostToolPath,
  linkDockerComposePlugin,
  loadRuntimeCompose,
  resolveDockerComposePluginPath,
  resolveDockerHost,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";

const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const RELAY_SOCKET_POLL_MS = 100;
const RELAY_SOCKET_TIMEOUT_MS = 10_000;
const TASK_READY_TIMEOUT_MS = 10_000;
const MAX_PORT_BIND_ATTEMPTS = 5;
const ABORT_KILL_GRACE_MS = 2_000;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Invocation payload passed to an inner Compose command runner. */
export type InnerContainerCommandInvocation = {
  command: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  input?: Buffer;
  signal?: AbortSignal;
};

/** Injectable process execution runner for inner Compose provisioning. */
export type InnerContainerExecRunner = (
  invocation: Readonly<InnerContainerCommandInvocation>,
) => Promise<{ stdout: string; stderr: string }>;

/** Context passed when copying a verified public fixture into `/app`. */
export type SyncFixtureToContainerContext = {
  fixture: Readonly<Fixture>;
  stagedHostDir: string;
  containerId: string;
};

/** Options accepted by `buildInnerComposeEnv`. */
export type BuildInnerComposeEnvOptions = {
  composeHome: string;
  taskImage: string;
  supervisorImage: string;
  stagedRuntime: string;
  stagedNode: string;
  arm: Slot["arm"];
  upstreamOrigin: string;
  relayPort: number;
  relayAuthToken: string;
  dockerHost?: string;
  toolPath?: string;
};

/** Options accepted by `provisionInnerContainer`. */
export type ProvisionInnerContainerOptions = {
  slot: Readonly<Slot>;
  campaign: Readonly<Campaign>;
  stagedCacheDir: string;
  repoRoot: string;
  workRoot: string;
  upstream: URL;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  toolPath?: string;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
    metadata?: Readonly<{ projectName: string }>,
  ) => void | Promise<void>;
  execCommand?: InnerContainerExecRunner;
};

/** Running isolated inner stack handle from `provisionInnerContainer`. */
export type ProvisionedInnerContainer = {
  containerId: string;
  containerWorkDir: string;
  relayPort: number;
  relayAuthToken: string;
  projectName: string;
  syncFixtureToContainer: (
    context: Readonly<SyncFixtureToContainerContext>,
  ) => Promise<void>;
  cleanup: () => Promise<void>;
};

type PortReservation = {
  port: number;
  release: () => Promise<void>;
};

type WaitForSupervisorSocketOptions = {
  supervisorId: string;
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  deadlineMs: number;
  signal?: AbortSignal;
};

type WaitForTaskLoopbackOptions = {
  taskId: string;
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  deadlineMs: number;
  signal?: AbortSignal;
};

type CreateInnerCleanupOptions = {
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  composeHome: string;
  execCommand: InnerContainerExecRunner;
};

type ComposeArgsAndEnvOptions = {
  provisionOptions: Readonly<ProvisionInnerContainerOptions>;
  realRepo: string;
  composeHome: string;
  overridePath: string;
  projectName: string;
  relayPort: number;
  relayAuthToken: string;
  dockerHost?: string;
};

type InnerComposeSetupContext = {
  realWork: string;
  relayPort: number;
  releasePortReservation: () => Promise<void>;
  relayAuthToken: string;
  projectName: string;
  composeBaseArgs: string[];
  env: Record<string, string>;
  cleanup: () => Promise<void>;
};

const CONTAINER_POPULATE_FIXTURE_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const root = process.argv[1];",
  "const raw = fs.readFileSync(0, 'utf8');",
  "const payload = JSON.parse(raw);",
  "const assertSafe = (rel) => {",
  "  if (!rel || rel.startsWith('/') || rel.includes('\\\\') || rel.includes('\\0')) throw new Error('unsafe path');",
  "  if (rel.split('/').some((s) => !s || s === '.' || s === '..')) throw new Error('unsafe segment');",
  "};",
  "for (const entry of payload.entries) {",
  "  assertSafe(entry.path);",
  "  const target = path.join(root, ...entry.path.split('/'));",
  "  if (entry.type === 'dir') {",
  "    fs.mkdirSync(target, { recursive: false, mode: entry.mode });",
  "    fs.chmodSync(target, entry.mode);",
  "  } else if (entry.type === 'file') {",
  "    fs.writeFileSync(target, Buffer.from(entry.base64, 'base64'), { flag: 'wx', mode: entry.mode });",
  "    fs.chmodSync(target, entry.mode);",
  "  } else {",
  "    throw new Error('unsupported entry type');",
  "  }",
  "}",
].join("\n");

const TASK_LOOPBACK_PROBE_SCRIPT = [
  "const net = require('node:net');",
  "const sock = net.connect(11434, '127.0.0.1');",
  "sock.setTimeout(500);",
  "sock.once('connect', () => { sock.destroy(); process.exit(0); });",
  "sock.once('timeout', () => { sock.destroy(); process.exit(1); });",
  "sock.once('error', () => { sock.destroy(); process.exit(1); });",
].join("\n");

/**
 * Builds the per-slot Compose override YAML pairing
 * `evals/magpie/runtime/compose.yaml` with the authenticated `supervisor`
 * forwarder, `task` loopback forwarder, `pull_policy: never`, and
 * UID-10001-owned `/app` tmpfs.
 *
 * @returns Deterministic Compose override YAML string.
 */
export function buildInnerComposeOverrideYaml(): string {
  return [
    "services:",
    "  supervisor:",
    "    pull_policy: never",
    "    environment:",
    '      MAGPIE_RELAY_PORT: "${MAGPIE_RELAY_PORT:?MAGPIE_RELAY_PORT is required}"',
    '      MAGPIE_RELAY_TOKEN: "${MAGPIE_RELAY_TOKEN:?MAGPIE_RELAY_TOKEN is required}"',
    "    command:",
    "      - /opt/m2/bin/node",
    "      - /opt/m2/workspace/scripts/magpie-eval/relay/forwarder.ts",
    "      - --listen-socket",
    "      - /run/m2/relay/slot.sock",
    "      - --upstream-url",
    "      - http://host.docker.internal:${MAGPIE_RELAY_PORT:?MAGPIE_RELAY_PORT is required}",
    "      - --auth-token-env",
    "      - MAGPIE_RELAY_TOKEN",
    "  task:",
    "    pull_policy: never",
    "    depends_on:",
    "      - supervisor",
    "    tmpfs:",
    "      - /app:rw,nosuid,nodev,mode=0755,uid=10001,gid=10001",
    "    command:",
    "      - /opt/m2/bin/node",
    "      - /opt/m2/workspace/scripts/magpie-eval/relay/forwarder.ts",
    "      - --socket",
    "      - /run/m2/relay/slot.sock",
    "      - --host",
    "      - 127.0.0.1",
    "      - --port",
    '      - "11434"',
    "",
  ].join("\n");
}

/**
 * Builds the sterile environment dictionary passed to `docker compose` for
 * one isolated inner container stack.
 *
 * @param options Pinned images, staged runtime paths, arm, relay, and tool env.
 * @returns Clean environment record (never exposing host credentials).
 */
export function buildInnerComposeEnv(
  options: Readonly<BuildInnerComposeEnvOptions>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.composeHome,
    PATH: options.toolPath ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    MAGPIE_TASK_IMAGE: options.taskImage,
    MAGPIE_SUPERVISOR_IMAGE: options.supervisorImage,
    MAGPIE_STAGED_RUNTIME: options.stagedRuntime,
    MAGPIE_STAGED_NODE: options.stagedNode,
    MAGPIE_ARM: options.arm,
    MAGPIE_OLLAMA_UPSTREAM: options.upstreamOrigin,
    MAGPIE_RELAY_PORT: String(options.relayPort),
    MAGPIE_RELAY_TOKEN: options.relayAuthToken,
  };
  if (options.dockerHost !== undefined) {
    env["DOCKER_HOST"] = options.dockerHost;
  }
  return env;
}

/** Reads one regular file without following symlinks and checks SHA-256. */
async function _readVerifiedFixtureFile(
  stagedHostDir: string,
  entry: Readonly<Extract<TreeEntryDigest, { type: "file" }>>,
): Promise<Buffer> {
  const fullPath = join(stagedHostDir, ...entry.path.split("/"));
  const stats = await lstat(fullPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Staged fixture entry must be regular file: ${entry.path}`);
  }
  const handle = await open(fullPath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`Staged fixture entry changed: ${entry.path}`);
    }
    const bytes = await handle.readFile();
    if (sha256Hex(bytes) !== entry.sha256) {
      throw new Error(`Staged fixture SHA-256 mismatch: ${entry.path}`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Serializes ONLY verified public fixture dirs/files from `stagedHostDir` into
 * a JSON payload for UID-10001 extraction into container `/app`.
 *
 * @param fixture Verified Task 10 `Fixture`.
 * @param stagedHostDir Host directory populated by `stagePublicFixture`.
 * @returns UTF-8 JSON `Buffer` containing ordered dirs followed by files.
 */
export async function buildInnerFixtureSyncPayload(
  fixture: Readonly<Fixture>,
  stagedHostDir: string,
): Promise<Buffer> {
  const dirs = fixture.publicTree
    .filter((entry): entry is Extract<TreeEntryDigest, { type: "dir" }> => {
      return entry.type === "dir";
    })
    .map((entry) => {
      return { path: entry.path, type: "dir" as const, mode: entry.mode };
    });
  const fileEntries = fixture.publicTree.filter(
    (entry): entry is Extract<TreeEntryDigest, { type: "file" }> => {
      return entry.type === "file";
    },
  );
  const files = await Promise.all(
    fileEntries.map(async (entry) => {
      const bytes = await _readVerifiedFixtureFile(stagedHostDir, entry);
      return {
        path: entry.path,
        type: "file" as const,
        mode: entry.mode,
        base64: bytes.toString("base64"),
      };
    }),
  );
  return Buffer.from(JSON.stringify({ entries: [...dirs, ...files] }), "utf8");
}

/** Returns true iff an optional `AbortSignal` has fired (avoids stale TS narrowing across `await`). */
function _isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Sleeps for `delayMs`, rejecting immediately when `signal` aborts. */
function _sleepAbortable(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (_isAborted(signal)) {
    return Promise.reject(new Error("Inner container provisioning aborted."));
  }
  return new Promise((resolvePromise, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Inner container provisioning aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, delayMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Attaches `SIGTERM` -> `SIGKILL` abort handling to a spawned command child. */
function _bindChildAbortSignal(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
): () => void {
  if (signal === undefined) {
    return () => {};
  }
  let killTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, ABORT_KILL_GRACE_MS);
    killTimer.unref();
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return () => {
    signal.removeEventListener("abort", onAbort);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
  };
}

/** Maps an inner Compose/Docker invocation to a safe logical resource ID. */
function _resolveInnerCommandResourceId(
  invocation: Readonly<InnerContainerCommandInvocation>,
): string {
  if (invocation.command !== "docker") {
    return "inner-subprocess:command";
  }
  const subcommand = invocation.argv[0];
  if (subcommand === "compose") {
    const action = invocation.argv.find((token) => {
      return token === "up" || token === "down" || token === "ps";
    });
    return `inner-compose:${action ?? "command"}`;
  }
  if (subcommand === "exec" || subcommand === "inspect") {
    return `inner-container:${subcommand}`;
  }
  return "inner-docker:command";
}

const INNER_RETRY_HINT =
  "Verify Docker and Compose daemon availability, then retry." as const;

/** Builds a standardized `SafeBoundaryFaultError` for inner subprocesses. */
function _innerSubprocessFault(
  resourceId: string,
  exitCode?: number | null,
  signal?: string | null,
): Error {
  return createBoundaryFaultError({
    faultCode: "process_error",
    resourceId,
    retryHint: INNER_RETRY_HINT,
    exitCode,
    signal,
  });
}

/** Executes one host command without a shell, propagating abort signals cleanly. */
function _defaultExecCommand(
  invocation: Readonly<InnerContainerCommandInvocation>,
): Promise<{ stdout: string; stderr: string }> {
  const resourceId = _resolveInnerCommandResourceId(invocation);
  if (invocation.signal?.aborted === true) {
    return Promise.reject(new Error(`Aborted ${resourceId} before launch.`));
  }
  return new Promise((resolvePromise, reject) => {
    const stdinMode = invocation.input === undefined ? "ignore" : "pipe";
    const child = spawn(invocation.command, [...invocation.argv], {
      env: { ...invocation.env },
      stdio: [stdinMode, "pipe", "pipe"],
    });
    const unbindAbort = _bindChildAbortSignal(child, invocation.signal);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.resume();
    if (invocation.input !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(invocation.input);
    }
    child.once("error", () => {
      unbindAbort();
      reject(_innerSubprocessFault(resourceId));
    });
    child.once("close", (code, sig) => {
      unbindAbort();
      if (code === 0) {
        resolvePromise({ stdout, stderr: "" });
        return;
      }
      reject(_innerSubprocessFault(resourceId, code, sig));
    });
  });
}

/** Extracts an errno code from an unknown error object. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Binds and holds an ephemeral TCP port on `0.0.0.0` until `release()`. */
async function _holdEphemeralPort(attempt = 1): Promise<PortReservation> {
  const holder = createServer();
  try {
    await new Promise<void>((resolvePromise, reject) => {
      holder.once("error", reject);
      holder.listen(0, "0.0.0.0", () => {
        holder.off("error", reject);
        resolvePromise();
      });
    });
  } catch (error: unknown) {
    holder.close();
    if (
      _errorCode(error) === "EADDRINUSE" &&
      attempt < MAX_PORT_BIND_ATTEMPTS
    ) {
      return _holdEphemeralPort(attempt + 1);
    }
    throw error;
  }
  const address = holder.address();
  if (address === null || typeof address === "string") {
    holder.close();
    throw new Error("Failed to allocate host TCP port for inner relay.");
  }
  let releasePromise: Promise<void> | undefined;
  return {
    port: address.port,
    release: () => {
      if (releasePromise === undefined) {
        releasePromise = new Promise<void>((resolveClose) => {
          holder.close(() => {
            resolveClose();
          });
        });
      }
      return releasePromise;
    },
  };
}

/** Resolves host Docker socket and Compose CLI plugin for live stacks. */
async function _resolveInnerHostDockerTools(
  options: Readonly<ProvisionInnerContainerOptions>,
): Promise<{ dockerHost?: string; composePluginPath?: string }> {
  const isLive = options.execCommand === undefined;
  const [dockerHost, composePluginPath] = await Promise.all([
    options.dockerHost !== undefined
      ? resolveDockerHost({ explicit: options.dockerHost })
      : isLive
        ? resolveDockerHost()
        : Promise.resolve(undefined),
    options.dockerComposePluginPath !== undefined
      ? resolveDockerComposePluginPath({
          explicit: options.dockerComposePluginPath,
        })
      : isLive
        ? resolveDockerComposePluginPath()
        : Promise.resolve(undefined),
  ]);
  return { dockerHost, composePluginPath };
}

/** Checks via `docker inspect` whether `containerId` is still running. */
async function _isContainerRunning(
  containerId: string,
  env: Readonly<Record<string, string>>,
  execCommand: InnerContainerExecRunner,
  signal?: AbortSignal,
): Promise<boolean> {
  const inspected = await execCommand({
    command: "docker",
    argv: ["inspect", "--format", "{{.State.Running}}", containerId],
    env,
    signal,
  });
  return inspected.stdout.trim() === "true";
}

/** Handles one failed supervisor-socket probe, throwing on abort/exit/timeout. */
async function _handleSupervisorProbeError(
  options: Readonly<WaitForSupervisorSocketOptions>,
  error: unknown,
): Promise<void> {
  if (_isAborted(options.signal)) {
    throw new Error("Inner container provisioning aborted.", { cause: error });
  }
  const running = await _isContainerRunning(
    options.supervisorId,
    options.env,
    options.execCommand,
    options.signal,
  ).catch(() => {
    return false;
  });
  if (!running) {
    throw new Error(
      "Inner supervisor container exited before relay socket became ready.",
      { cause: error },
    );
  }
  if (Date.now() >= options.deadlineMs) {
    throw new Error(
      "Inner supervisor relay socket did not become ready in time.",
      { cause: error },
    );
  }
}

/** Polls supervisor until `/run/m2/relay/slot.sock` exists as a socket. */
async function _waitForSupervisorSocket(
  options: Readonly<WaitForSupervisorSocketOptions>,
): Promise<void> {
  if (_isAborted(options.signal)) {
    throw new Error("Inner container provisioning aborted.");
  }
  try {
    await options.execCommand({
      command: "docker",
      argv: [
        "exec",
        "-u",
        "10002:10002",
        options.supervisorId,
        "test",
        "-S",
        "/run/m2/relay/slot.sock",
      ],
      env: options.env,
      signal: options.signal,
    });
    return;
  } catch (error: unknown) {
    await _handleSupervisorProbeError(options, error);
  }
  await _sleepAbortable(RELAY_SOCKET_POLL_MS, options.signal);
  return _waitForSupervisorSocket(options);
}

/** Executes a single in-container TCP probe against `127.0.0.1:11434`. */
function _probeTaskLoopbackOnce(
  options: Readonly<WaitForTaskLoopbackOptions>,
): Promise<{ stdout: string; stderr: string }> {
  return options.execCommand({
    command: "docker",
    argv: [
      "exec",
      "-u",
      "10002:10002",
      options.taskId,
      EVAL_NODE_PATH,
      "-e",
      TASK_LOOPBACK_PROBE_SCRIPT,
    ],
    env: options.env,
    signal: options.signal,
  });
}

/** Polls `task` container health and `127.0.0.1:11434` loopback readiness. */
async function _waitForTaskLoopbackReady(
  options: Readonly<WaitForTaskLoopbackOptions>,
): Promise<void> {
  if (_isAborted(options.signal)) {
    throw new Error("Inner container provisioning aborted.");
  }
  const running = await _isContainerRunning(
    options.taskId,
    options.env,
    options.execCommand,
    options.signal,
  );
  if (!running) {
    throw new Error(
      "Inner task container exited before loopback 127.0.0.1:11434 became ready.",
    );
  }
  try {
    await _probeTaskLoopbackOnce(options);
    return;
  } catch (error: unknown) {
    if (_isAborted(options.signal)) {
      throw new Error("Inner container provisioning aborted.", {
        cause: error,
      });
    }
    if (Date.now() >= options.deadlineMs) {
      throw new Error(
        "Inner task loopback 127.0.0.1:11434 did not become ready in time.",
        { cause: error },
      );
    }
  }
  await _sleepAbortable(RELAY_SOCKET_POLL_MS, options.signal);
  return _waitForTaskLoopbackReady(options);
}

/** Extracts and validates a Docker container ID from `compose ps -q`. */
function _parseComposeContainerId(stdout: string, service: string): string {
  const containerId = stdout.trim().split(/\s+/)[0] ?? "";
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw new Error(
      `Failed to resolve container ID for inner Compose service "${service}".`,
    );
  }
  return containerId;
}

/** Starts one Compose service detached and returns its validated container ID. */
async function _startAndLocateComposeService(options: {
  service: "supervisor" | "task";
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  signal?: AbortSignal;
}): Promise<string> {
  await options.execCommand({
    command: "docker",
    argv: [...options.composeBaseArgs, "up", "-d", options.service],
    env: options.env,
    signal: options.signal,
  });
  const ps = await options.execCommand({
    command: "docker",
    argv: [...options.composeBaseArgs, "ps", "-q", options.service],
    env: options.env,
    signal: options.signal,
  });
  return _parseComposeContainerId(ps.stdout, options.service);
}

/** Starts `supervisor`, awaits socket, starts `task`, and awaits loopback. */
async function _startInnerComposeServices(options: {
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  signal?: AbortSignal;
}): Promise<string> {
  const { composeBaseArgs, env, execCommand, signal } = options;
  const supervisorId = await _startAndLocateComposeService({
    service: "supervisor",
    composeBaseArgs,
    env,
    execCommand,
    signal,
  });
  await _waitForSupervisorSocket({
    supervisorId,
    env,
    execCommand,
    deadlineMs: Date.now() + RELAY_SOCKET_TIMEOUT_MS,
    signal,
  });
  const taskId = await _startAndLocateComposeService({
    service: "task",
    composeBaseArgs,
    env,
    execCommand,
    signal,
  });
  await _waitForTaskLoopbackReady({
    taskId,
    env,
    execCommand,
    deadlineMs: Date.now() + TASK_READY_TIMEOUT_MS,
    signal,
  });
  return taskId;
}

/** Writes private `composeHome` and override YAML under `workRoot`. */
async function _prepareInnerComposeFiles(options: {
  workRoot: string;
  composePluginPath?: string;
}): Promise<{ composeHome: string; overridePath: string }> {
  const canonicalWork = await realpath(options.workRoot);
  const composeHome = join(canonicalWork, "compose-home");
  await mkdir(composeHome, { recursive: true, mode: 0o700 });
  await chmod(composeHome, 0o700);
  if (options.composePluginPath !== undefined) {
    await linkDockerComposePlugin(composeHome, options.composePluginPath);
  }
  const overridePath = join(canonicalWork, "compose-override.yaml");
  await writeFile(overridePath, buildInnerComposeOverrideYaml(), {
    flag: "wx",
    mode: 0o600,
  });
  return { composeHome, overridePath };
}

/** Creates an idempotent shared-promise Compose teardown callback. */
function _createInnerCleanup(
  options: Readonly<CreateInnerCleanupOptions>,
): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return () => {
    if (cleanupPromise === undefined) {
      cleanupPromise = (async () => {
        await options.execCommand({
          command: "docker",
          argv: [...options.composeBaseArgs, "down", "-v", "--remove-orphans"],
          env: options.env,
        });
        await rm(options.composeHome, {
          recursive: true,
          force: true,
        }).catch(() => {});
      })();
    }
    return cleanupPromise;
  };
}

/** Builds the UID-10001 container fixture sync callback for `/app`. */
function _createFixtureSyncCallback(
  env: Readonly<Record<string, string>>,
  execCommand: InnerContainerExecRunner,
): ProvisionedInnerContainer["syncFixtureToContainer"] {
  return async (syncCtx) => {
    const payload = await buildInnerFixtureSyncPayload(
      syncCtx.fixture,
      syncCtx.stagedHostDir,
    );
    await execCommand({
      command: "docker",
      argv: [
        "exec",
        "-i",
        "-u",
        WORKER_UID_GID,
        syncCtx.containerId,
        EVAL_NODE_PATH,
        "-e",
        CONTAINER_POPULATE_FIXTURE_SCRIPT,
        EVAL_CWD,
      ],
      env,
      input: payload,
    });
  };
}

/** Builds Compose base args and sterile env for one inner slot stack. */
function _buildComposeInvocationArgsAndEnv(
  options: Readonly<ComposeArgsAndEnvOptions>,
): { composeBaseArgs: string[]; env: Record<string, string> } {
  const { provisionOptions } = options;
  const composePath = join(
    options.realRepo,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  const composeBaseArgs = [
    "compose",
    "-p",
    options.projectName,
    "-f",
    composePath,
    "-f",
    options.overridePath,
  ];
  const env = buildInnerComposeEnv({
    composeHome: options.composeHome,
    taskImage: provisionOptions.campaign.digests.innerImage,
    supervisorImage: provisionOptions.campaign.digests.supervisorImage,
    stagedRuntime: join(
      provisionOptions.stagedCacheDir,
      "runtime",
      "workspace",
    ),
    stagedNode: join(provisionOptions.stagedCacheDir, "runtime", "bin"),
    arm: provisionOptions.slot.arm,
    upstreamOrigin: provisionOptions.upstream.origin,
    relayPort: options.relayPort,
    relayAuthToken: options.relayAuthToken,
    dockerHost: options.dockerHost,
    toolPath: provisionOptions.toolPath,
  });
  return { composeBaseArgs, env };
}

type AssembleInnerComposeContextOptions = {
  provisionOptions: Readonly<ProvisionInnerContainerOptions>;
  realRepo: string;
  realWork: string;
  composeHome: string;
  overridePath: string;
  portHold: Readonly<PortReservation>;
  dockerHost?: string;
  execCommand: InnerContainerExecRunner;
};

/** Assembles `InnerComposeSetupContext` once files and port hold exist. */
function _assembleInnerComposeContext(
  options: Readonly<AssembleInnerComposeContextOptions>,
): InnerComposeSetupContext {
  const relayAuthToken = randomBytes(24).toString("hex");
  const projectName = `magpie-inner-${randomBytes(6).toString("hex")}`;
  const { composeBaseArgs, env } = _buildComposeInvocationArgsAndEnv({
    provisionOptions: options.provisionOptions,
    realRepo: options.realRepo,
    composeHome: options.composeHome,
    overridePath: options.overridePath,
    projectName,
    relayPort: options.portHold.port,
    relayAuthToken,
    dockerHost: options.dockerHost,
  });
  return {
    realWork: options.realWork,
    relayPort: options.portHold.port,
    releasePortReservation: options.portHold.release,
    relayAuthToken,
    projectName,
    composeBaseArgs,
    env,
    cleanup: _createInnerCleanup({
      composeBaseArgs,
      env,
      composeHome: options.composeHome,
      execCommand: options.execCommand,
    }),
  };
}

/** Prepares validated Compose paths, port hold, sterile env, and cleanup. */
async function _setupInnerComposeContext(
  options: Readonly<ProvisionInnerContainerOptions>,
  execCommand: InnerContainerExecRunner,
): Promise<InnerComposeSetupContext> {
  const [tools, portHold, realRepo, realWork] = await Promise.all([
    _resolveInnerHostDockerTools(options),
    _holdEphemeralPort(),
    realpath(options.repoRoot),
    realpath(options.workRoot),
  ]);
  try {
    const { composeHome, overridePath } = await _prepareInnerComposeFiles({
      workRoot: realWork,
      composePluginPath: tools.composePluginPath,
    });
    return _assembleInnerComposeContext({
      provisionOptions: options,
      realRepo,
      realWork,
      composeHome,
      overridePath,
      portHold,
      dockerHost: tools.dockerHost,
      execCommand,
    });
  } catch (error: unknown) {
    await portHold.release().catch(() => {});
    throw error;
  }
}

/** Creates coordinated teardown awaiting startup before releasing port and Compose. */
function _createCoordinatedInnerCleanup(
  ctx: Readonly<InnerComposeSetupContext>,
  getStartupSettled: () => Promise<void>,
): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return () => {
    if (cleanupPromise === undefined) {
      cleanupPromise = (async () => {
        await getStartupSettled().catch(() => {});
        await ctx.releasePortReservation().catch(() => {});
        await ctx.cleanup();
      })();
    }
    return cleanupPromise;
  };
}

/** Builds the returned `ProvisionedInnerContainer` handle after startup. */
function _buildProvisionedInnerHandle(options: {
  containerId: string;
  ctx: Readonly<InnerComposeSetupContext>;
  execCommand: InnerContainerExecRunner;
  cleanup: () => Promise<void>;
}): ProvisionedInnerContainer {
  return {
    containerId: options.containerId,
    containerWorkDir: join(options.ctx.realWork, "fixture-public"),
    relayPort: options.ctx.relayPort,
    relayAuthToken: options.ctx.relayAuthToken,
    projectName: options.ctx.projectName,
    syncFixtureToContainer: _createFixtureSyncCallback(
      options.ctx.env,
      options.execCommand,
    ),
    cleanup: options.cleanup,
  };
}

/**
 * Provisions a fresh, isolated inner container stack via
 * `evals/magpie/runtime/compose.yaml`, pinned `innerImage`/`supervisorImage`,
 * and read-only staged runtime mounts, holding the ephemeral relay port across
 * Compose startup, verifying `task` liveness and `127.0.0.1:11434` readiness,
 * and returning `containerId`, `containerWorkDir`, relay config, fixture sync
 * helper, and guaranteed teardown `cleanup()`.
 *
 * @param options Slot, campaign pins, staged cache, repo root, work root.
 * @returns Running `ProvisionedInnerContainer` handle.
 */
export async function provisionInnerContainer(
  options: Readonly<ProvisionInnerContainerOptions>,
): Promise<ProvisionedInnerContainer> {
  if (_isAborted(options.signal)) {
    throw new Error("Inner container provisioning aborted before start.");
  }
  await loadRuntimeCompose(options.repoRoot);
  const execCommand = options.execCommand ?? _defaultExecCommand;
  const ctx = await _setupInnerComposeContext(options, execCommand);
  let startupSettled: Promise<void> = Promise.resolve();
  const coordinatedCleanup = _createCoordinatedInnerCleanup(ctx, () => {
    return startupSettled;
  });
  await options.onTeardownRegistered?.(coordinatedCleanup, {
    projectName: ctx.projectName,
  });
  try {
    if (_isAborted(options.signal)) {
      throw new Error(
        "Inner container provisioning aborted before Compose up.",
      );
    }
    const startPromise = _startInnerComposeServices({
      composeBaseArgs: ctx.composeBaseArgs,
      env: ctx.env,
      execCommand,
      signal: options.signal,
    });
    startupSettled = startPromise.then(
      () => {},
      () => {},
    );
    const containerId = await startPromise;
    await ctx.releasePortReservation();
    return _buildProvisionedInnerHandle({
      containerId,
      ctx,
      execCommand,
      cleanup: coordinatedCleanup,
    });
  } catch (error: unknown) {
    await coordinatedCleanup().catch(() => {});
    throw error;
  }
}
