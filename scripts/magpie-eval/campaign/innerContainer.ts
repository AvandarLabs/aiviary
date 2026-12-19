import { execFile, spawn } from "node:child_process";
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
import { promisify } from "node:util";
import { EVAL_CWD, EVAL_NODE_PATH } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import type { Campaign } from "../evidence/schemas.ts";
import type { Fixture, TreeEntryDigest } from "../fixtures/fixtures.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  buildDefaultHostToolPath,
  linkDockerComposePlugin,
  loadRuntimeCompose,
  resolveDockerComposePluginPath,
  resolveDockerHost,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";

const execFileAsync = promisify(execFile);
const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const RELAY_SOCKET_POLL_MS = 100;
const RELAY_SOCKET_TIMEOUT_MS = 10_000;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Injectable process execution runner for inner Compose provisioning. */
export type InnerContainerExecRunner = (
  invocation: Readonly<{
    command: string;
    argv: readonly string[];
    env: Readonly<Record<string, string>>;
    input?: Buffer;
  }>,
) => Promise<{ stdout: string; stderr: string }>;

/** Context passed when copying a verified staged public fixture into `/app`. */
export type SyncFixtureToContainerContext = {
  fixture: Readonly<Fixture>;
  stagedHostDir: string;
  containerId: string;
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
  execCommand?: InnerContainerExecRunner;
};

/** Running isolated inner container stack handle returned by `provisionInnerContainer`. */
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

/**
 * Builds the per-slot Compose override YAML pairing `evals/magpie/runtime/compose.yaml`
 * with the authenticated `supervisor` forwarder, `task` loopback forwarder,
 * `pull_policy: never`, and UID-10001-owned `/app` tmpfs.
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
  options: Readonly<{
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
  }>,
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

/** Reads one verified regular file without following symlinks and checks SHA-256. */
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

/** Executes one host command without a shell, optionally writing stdin bytes. */
function _defaultExecCommand(
  invocation: Readonly<{
    command: string;
    argv: readonly string[];
    env: Readonly<Record<string, string>>;
    input?: Buffer;
  }>,
): Promise<{ stdout: string; stderr: string }> {
  if (invocation.input === undefined) {
    return execFileAsync(invocation.command, [...invocation.argv], {
      env: { ...invocation.env },
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn(invocation.command, [...invocation.argv], {
      env: { ...invocation.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(invocation.input);
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `${invocation.command} exited with status ${String(code)}: ${stderr.trim()}`,
        ),
      );
    });
  });
}

/** Allocates a free host TCP port on `0.0.0.0` for the per-slot inner relay. */
async function _reserveEphemeralPort(): Promise<number> {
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
      throw new Error("Failed to allocate host TCP port for inner relay.");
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

/** Resolves host Docker socket and Compose CLI plugin for live inner stacks. */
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

/** Polls supervisor container until `/run/m2/relay/slot.sock` exists as a socket. */
async function _waitForSupervisorSocket(options: {
  supervisorId: string;
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  deadlineMs: number;
}): Promise<void> {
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
    });
    return;
  } catch (error: unknown) {
    if (Date.now() >= options.deadlineMs) {
      throw new Error(
        "Inner supervisor relay socket did not become ready in time.",
        { cause: error },
      );
    }
  }
  await new Promise<void>((resolveWait) => {
    setTimeout(resolveWait, RELAY_SOCKET_POLL_MS);
  });
  return _waitForSupervisorSocket(options);
}

/** Extracts and validates a single Docker container ID from `compose ps -q`. */
function _parseComposeContainerId(stdout: string, service: string): string {
  const containerId = stdout.trim().split(/\s+/)[0] ?? "";
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw new Error(
      `Failed to resolve container ID for inner Compose service "${service}".`,
    );
  }
  return containerId;
}

/** Starts `supervisor`, waits for socket, starts `task`, and returns task container ID. */
async function _startInnerComposeServices(options: {
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
}): Promise<string> {
  const { composeBaseArgs, env, execCommand } = options;
  await execCommand({
    command: "docker",
    argv: [...composeBaseArgs, "up", "-d", "supervisor"],
    env,
  });
  const supPs = await execCommand({
    command: "docker",
    argv: [...composeBaseArgs, "ps", "-q", "supervisor"],
    env,
  });
  const supervisorId = _parseComposeContainerId(supPs.stdout, "supervisor");
  await _waitForSupervisorSocket({
    supervisorId,
    env,
    execCommand,
    deadlineMs: Date.now() + RELAY_SOCKET_TIMEOUT_MS,
  });
  await execCommand({
    command: "docker",
    argv: [...composeBaseArgs, "up", "-d", "task"],
    env,
  });
  const taskPs = await execCommand({
    command: "docker",
    argv: [...composeBaseArgs, "ps", "-q", "task"],
    env,
  });
  return _parseComposeContainerId(taskPs.stdout, "task");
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

/** Creates the idempotent Compose teardown callback removing containers and volumes. */
function _createInnerCleanup(options: {
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  composeHome: string;
  execCommand: InnerContainerExecRunner;
}): () => Promise<void> {
  let cleaned = false;
  return async () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    try {
      await options.execCommand({
        command: "docker",
        argv: [...options.composeBaseArgs, "down", "-v", "--remove-orphans"],
        env: options.env,
      });
    } finally {
      await rm(options.composeHome, { recursive: true, force: true }).catch(
        () => {},
      );
    }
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

/** Prepares validated Compose paths, sterile env, and cleanup callback. */
async function _setupInnerComposeContext(
  options: Readonly<ProvisionInnerContainerOptions>,
  execCommand: InnerContainerExecRunner,
) {
  const [tools, relayPort, realRepo, realWork] = await Promise.all([
    _resolveInnerHostDockerTools(options),
    _reserveEphemeralPort(),
    realpath(options.repoRoot),
    realpath(options.workRoot),
  ]);
  const relayAuthToken = randomBytes(24).toString("hex");
  const projectName = `magpie-inner-${randomBytes(6).toString("hex")}`;
  const { composeHome, overridePath } = await _prepareInnerComposeFiles({
    workRoot: realWork,
    composePluginPath: tools.composePluginPath,
  });
  const { composeBaseArgs, env } = _buildComposeInvocationArgsAndEnv({
    provisionOptions: options,
    realRepo,
    composeHome,
    overridePath,
    projectName,
    relayPort,
    relayAuthToken,
    dockerHost: tools.dockerHost,
  });
  const cleanup = _createInnerCleanup({
    composeBaseArgs,
    env,
    composeHome,
    execCommand,
  });
  return {
    realWork,
    relayPort,
    relayAuthToken,
    projectName,
    composeBaseArgs,
    env,
    cleanup,
  };
}

/**
 * Provisions a fresh, isolated inner container stack via
 * `evals/magpie/runtime/compose.yaml`, pinned `innerImage`/`supervisorImage`,
 * and read-only staged runtime mounts, returning its `containerId`,
 * `containerWorkDir`, authenticated relay config, public fixture copy helper,
 * and guaranteed teardown `cleanup()`.
 *
 * @param options Slot, campaign pins, staged cache, repo root, work root, upstream.
 * @returns Running `ProvisionedInnerContainer` handle.
 */
export async function provisionInnerContainer(
  options: Readonly<ProvisionInnerContainerOptions>,
): Promise<ProvisionedInnerContainer> {
  await loadRuntimeCompose(options.repoRoot);
  const execCommand = options.execCommand ?? _defaultExecCommand;
  const ctx = await _setupInnerComposeContext(options, execCommand);
  try {
    const containerId = await _startInnerComposeServices({
      composeBaseArgs: ctx.composeBaseArgs,
      env: ctx.env,
      execCommand,
    });
    return {
      containerId,
      containerWorkDir: join(ctx.realWork, "fixture-public"),
      relayPort: ctx.relayPort,
      relayAuthToken: ctx.relayAuthToken,
      projectName: ctx.projectName,
      syncFixtureToContainer: _createFixtureSyncCallback(ctx.env, execCommand),
      cleanup: ctx.cleanup,
    };
  } catch (error: unknown) {
    await ctx.cleanup().catch(() => {});
    throw error;
  }
}
