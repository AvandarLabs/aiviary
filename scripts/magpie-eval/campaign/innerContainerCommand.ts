import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import type { Fixture, TreeEntryDigest } from "../fixtures/fixtures.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import { buildDefaultHostToolPath } from "../supervisor/docker.ts";
import type {
  BuildInnerComposeEnvOptions,
  InnerContainerCommandInvocation,
  PortReservation,
} from "./innerContainerTypes.ts";

const MAX_PORT_BIND_ATTEMPTS = 5;
const ABORT_KILL_GRACE_MS = 2_000;

const INNER_RETRY_HINT =
  "Verify Docker and Compose daemon availability, then retry." as const;

/** Inline Node script run inside `/app` as UID 10001 to unpack a fixture. */
export const CONTAINER_POPULATE_FIXTURE_SCRIPT = [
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

/** Inline Node script run inside `task` to probe `127.0.0.1:11434`. */
export const TASK_LOOPBACK_PROBE_SCRIPT = [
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
  const bytes = await readRegularNoFollow(
    fullPath,
    `Staged fixture entry ${entry.path}`,
  );
  if (sha256Hex(bytes) !== entry.sha256) {
    throw new Error(`Staged fixture SHA-256 mismatch: ${entry.path}`);
  }
  return bytes;
}

/**
 * Serializes ONLY verified public fixture dirs/files from `stagedHostDir` into
 * a JSON payload for UID-10001 extraction into container `/app`.
 *
 * @param fixture Verified public `Fixture`.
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

/** Returns true iff an optional `AbortSignal` has fired. */
export function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Sleeps for `delayMs`, rejecting immediately when `signal` aborts. */
export function sleepAbortable(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (isSignalAborted(signal)) {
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

/** Attaches `SIGTERM` -> `SIGKILL` abort handling to a spawned child. */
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
function _getInnerCommandResourceId(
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

/** Executes one host command without a shell and propagates aborts. */
export function defaultExecInnerCommand(
  invocation: Readonly<InnerContainerCommandInvocation>,
): Promise<{ stdout: string; stderr: string }> {
  const resourceId = _getInnerCommandResourceId(invocation);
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

/** Binds and holds an ephemeral TCP port on `0.0.0.0` until `release()`. */
export async function holdEphemeralPort(attempt = 1): Promise<PortReservation> {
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
      getErrorCode(error) === "EADDRINUSE" &&
      attempt < MAX_PORT_BIND_ATTEMPTS
    ) {
      return holdEphemeralPort(attempt + 1);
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
