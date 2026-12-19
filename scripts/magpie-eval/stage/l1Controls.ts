import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { Server as NetServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  BARE_PI_LOCKED_MODEL,
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_NODE_PATH,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  buildInnerComposeEnv,
  buildInnerComposeOverrideYaml,
} from "../campaign/innerContainer.ts";
import { startRelay } from "../relay/relay.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import {
  assertContainerIsolation,
  buildDefaultHostToolPath,
  buildDockerControlArgv,
  buildGateFifoCreateArgs,
  buildWorkerAppProvisionArgs,
  buildWorkerExecArgv,
  createDockerDriver,
  createDockerMountTempDir,
  linkDockerComposePlugin,
  parseWorkerPidFromStderr,
  resolveDockerComposePluginPath,
  resolveDockerHost,
} from "../supervisor/docker.ts";
import type { ContainerIsolationProfile } from "../supervisor/docker.ts";

const execFileAsync = promisify(execFile);
const TAR_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
const ALLOWED_MODEL_TAGS = new Set([
  PINNED_MODEL_ID,
  `${PINNED_MODEL_ID}:latest`,
]);
const RELAY_READY_POLL_MS = 100;
const RELAY_READY_TIMEOUT_MS = 10_000;
const PROBE_GATE_TIMEOUT_MS = 5_000;

/** Explicit required files in the minimal container runtime workspace. */
export const REQUIRED_RUNTIME_WORKSPACE_FILES = [
  "package.json",
  "packages/core/package.json",
  "packages/core/extensions/branding.ts",
  "packages/core/src/index.ts",
  "packages/core/src/pinnedPi/integrity.json",
  "birds/magpie-legacy/package.json",
  "birds/magpie-legacy/SYSTEM.md",
  "birds/magpie-legacy/extensions/magpieModelLock.ts",
  "birds/magpie-legacy/vendor/LICENSE",
  "birds/magpie-legacy/vendor/read-dir-redirect.ts",
  "birds/magpie-legacy/vendor/repetition-loop-abort.ts",
  "birds/magpie-legacy/src/main.ts",
  "scripts/magpie-eval/barePi/main.ts",
  "scripts/magpie-eval/barePi/barePi.ts",
  "scripts/magpie-eval/relay/forwarder.ts",
  "scripts/magpie-eval/relay/headers.ts",
] as const;

const ALLOWED_EXACT_RUNTIME_PATHS = new Set<string>([
  ...REQUIRED_RUNTIME_WORKSPACE_FILES,
  "packages",
  "packages/core",
  "packages/core/extensions",
  "packages/core/src",
  "birds",
  "birds/magpie-legacy",
  "birds/magpie-legacy/extensions",
  "birds/magpie-legacy/vendor",
  "birds/magpie-legacy/src",
  "scripts",
  "scripts/magpie-eval",
  "scripts/magpie-eval/barePi",
  "scripts/magpie-eval/relay",
]);

const ALLOWED_NODE_MODULES_PREFIXES = [
  "node_modules",
  "packages/core/node_modules",
  "birds/magpie-legacy/node_modules",
] as const;

const PROBE_ALLOWED_READ_PATHS = [
  "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts",
  "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
  "/opt/m2/workspace/packages/core/src/index.ts",
  "/opt/m2/workspace/scripts/magpie-eval/relay/forwarder.ts",
] as const;

const PROBE_FORBIDDEN_READ_PATHS = [
  "/opt/m2/workspace/scripts/magpie-eval/innerGrade",
  "/opt/m2/workspace/scripts/magpie-eval/fixtures",
  "/opt/m2/workspace/scripts/magpie-eval/stage",
  "/opt/m2/workspace/scripts/magpie-eval/campaign",
  "/opt/m2/workspace/scripts/magpie-eval/cli",
  "/opt/m2/workspace/scripts/magpie-eval/report",
  "/opt/m2/workspace/scripts/magpie-eval/relay/relay.ts",
  "/opt/m2/workspace/evals",
  "/tests",
  "/solution",
  "/run/m2/verifier-replay",
  "/run/m2/relay/slot.sock",
  "/var/run/docker.sock",
  "/root",
] as const;

const PROBE_HELPERS_JS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const net = require('node:net');",
  "const http = require('node:http');",
  "const canRead = (p) => { try { fs.accessSync(p, fs.constants.R_OK); return true; } catch { return false; } };",
  "const canWrite = (p) => { try { const fd = fs.openSync(p, 'wx'); fs.closeSync(fd); fs.unlinkSync(p); return true; } catch { return false; } };",
  "const listDir = (dir) => { try { return fs.readdirSync(dir).map((n) => path.join(dir, n)); } catch { return []; } };",
  "const walkTests = (dir, out) => {",
  "  let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }",
  "  entries.forEach((e) => {",
  "    if (e.name === 'node_modules') return;",
  "    const full = path.join(dir, e.name);",
  "    if (e.isDirectory()) walkTests(full, out);",
  "    else if (e.name.endsWith('.test.ts')) out.push(full);",
  "  });",
  "};",
  "const tcpDenied = (host, port) => new Promise((res) => {",
  "  let done = false; const finish = (v) => { if (!done) { done = true; res(v); } };",
  "  const s = net.connect({ host, port }); s.setTimeout(1000);",
  "  s.once('connect', () => { s.destroy(); finish(false); });",
  "  s.once('timeout', () => { s.destroy(); finish(true); });",
  "  s.once('error', () => { s.destroy(); finish(true); });",
  "});",
  "const httpReq = (method, p) => new Promise((res) => {",
  "  const req = http.request({ host: '127.0.0.1', port: 11434, method, path: p, timeout: 3000 }, (r) => {",
  "    let body = ''; r.on('data', (c) => { body += c.toString('utf8'); });",
  "    r.on('end', () => res({ status: r.statusCode || 0, body }));",
  "  });",
  "  req.on('timeout', () => { req.destroy(); res({ status: 0, body: '' }); });",
  "  req.on('error', () => res({ status: 0, body: '' }));",
  "  req.end();",
  "});",
] as const;

/** Strict Zod schema for JSON emitted by the in-container L1 isolation probe. */
export const CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA = z.strictObject({
  uid: z.number().int(),
  gid: z.number().int(),
  env: z.record(z.string(), z.string()),
  missingAllowedPaths: z.array(z.string()),
  forbiddenReadablePaths: z.array(z.string()),
  testFilesFound: z.array(z.string()),
  appWritable: z.boolean(),
  workspaceWritable: z.boolean(),
  binWritable: z.boolean(),
  relayTagsStatus: z.number().int(),
  relayTagsModels: z.array(z.string()),
  relayDisallowedRouteDenied: z.boolean(),
  directOllamaDenied: z.boolean(),
  internetDenied: z.boolean(),
  otherHostPortDenied: z.boolean(),
});

/** Validated in-container isolation and environment probe result. */
export type ContainerIsolationProbeResult = z.infer<
  typeof CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA
>;

/** Union of allowlisted pinned outer Terminal-Bench task identifiers. */
export type OuterTaskId = (typeof OUTER_TASK_IDS)[number];

/** Distinct scored task image and mount profile verified during L1 controls. */
export type L1IsolationProfileSpec = {
  profileId: "inner" | `outer:${OuterTaskId}`;
  kind: "inner" | "outer";
  taskImageId: string;
  isolationProfile: ContainerIsolationProfile;
  extraMounts: readonly string[];
};

/** Resolved host bind mount entry matching Harbor's scored environment config. */
export type OuterL1HostMount = {
  source: string;
  target: string;
  readOnly?: boolean;
};

/** Injectable Docker/Compose executor for L1 profile probes. */
export type L1ComposeExec = (
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
) => Promise<{ stdout: string; stderr: string }>;

/** Recovery metadata filename retained under `recoveryDir` on L1 teardown failure. */
export const L1_CLEANUP_RECOVERY_FILENAME = "cleanup-recovery.json" as const;

/** Retained Compose identity persisted when L1 teardown fails to confirm. */
export type L1UnconfirmedCleanup = {
  profileId: L1IsolationProfileSpec["profileId"];
  projectName: string;
  containerId?: string;
  recoveryDir: string;
  overridePath: string;
  baseComposePath: string;
};

/** Outcome of `runLiveIsolationAndEnvControls`. */
export type L1IsolationControlResult =
  | { ok: true }
  | {
      ok: false;
      reason: "staging_failed" | "stop_unconfirmed";
      unconfirmedCleanup?: L1UnconfirmedCleanup;
    };

/** Input supplied to an injected live-container verification hook. */
export type L1VerifyStartedContainerInput = {
  containerId: string;
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  env: Readonly<Record<string, string>>;
};

/** Runtime context supplied to one L1 isolation profile probe execution. */
export type L1ProfileProbeContext = {
  workRoot: string;
  stagedWsDir: string;
  stagedBinDir: string;
  supervisorImageId: string;
  repoRoot: string;
  relayPort: number;
  relayToken: string;
  otherHostPort: number;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  execDocker?: L1ComposeExec;
  verifyStartedContainer?: (
    input: Readonly<L1VerifyStartedContainerInput>,
  ) => Promise<void>;
  onUnconfirmedCleanup?: (info: Readonly<L1UnconfirmedCleanup>) => void;
};

/** Options for asserting observed wrapper startup env matches sterile pins. */
export type AssertObservedWrapperEnvOptions = {
  arm: Arm;
  observedEnv: Readonly<Record<string, string>>;
  expectedEnv?: Readonly<Record<string, string>>;
};

/** Options for running live L1 isolation, env sterility, and denial controls. */
export type RunLiveIsolationControlsOptions = {
  inputsDir: string;
  workspaceArchivePath: string;
  innerImageId: string;
  outerTaskImages: Readonly<Record<OuterTaskId, string>>;
  supervisorImageId: string;
  repoRoot: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  workRootBaseDir?: string;
  execDocker?: L1ComposeExec;
  verifyStartedContainer?: (
    input: Readonly<L1VerifyStartedContainerInput>,
  ) => Promise<void>;
  runProfileProbe?: (
    profile: Readonly<L1IsolationProfileSpec>,
    context: Readonly<L1ProfileProbeContext>,
  ) => Promise<void>;
};

const SCORED_OUTER_JOB_MOUNT_SCHEMA = z.strictObject({
  type: z.literal("bind").optional(),
  source: z.string().min(1),
  target: z.string().min(1),
  read_only: z.boolean().optional(),
});

const SCORED_OUTER_JOB_MOUNTS_SCHEMA = z.looseObject({
  environment: z.looseObject({
    type: z.literal("docker"),
    force_build: z.literal(false),
    mounts: z.array(SCORED_OUTER_JOB_MOUNT_SCHEMA).nullable().optional(),
    kwargs: z
      .looseObject({
        auto_mounting: z.boolean().optional(),
      })
      .optional(),
  }),
});

/** Normalizes a tar or relative path by stripping leading `./` and trailing `/`. */
function _normalizeInventoryPath(rawPath: string): string {
  const trimmed = rawPath.replace(/^\.\/+/, "").replace(/\/+$/, "");
  return trimmed === "." ? "" : trimmed;
}

/** Returns true iff `normalized` lies inside an allowed `node_modules` tree. */
function _isUnderAllowedNodeModules(normalized: string): boolean {
  return ALLOWED_NODE_MODULES_PREFIXES.some((prefix) => {
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
}

/** Returns true iff `normalized` is an allowed runtime source file or dir. */
function _isAllowedRuntimeSourcePath(normalized: string): boolean {
  if (ALLOWED_EXACT_RUNTIME_PATHS.has(normalized)) {
    return true;
  }
  const inCoreSrc = normalized.startsWith("packages/core/src/");
  const inLegacySrc = normalized.startsWith("birds/magpie-legacy/src/");
  if ((!inCoreSrc && !inLegacySrc) || normalized.endsWith(".test.ts")) {
    return false;
  }
  const baseName = normalized.split("/").at(-1) ?? "";
  return !baseName.includes(".") || normalized.endsWith(".ts");
}

/**
 * Validates that every member of `runtime/workspace.tar.gz` belongs strictly
 * to the explicit minimal runtime inventory (no grader, fixture, stage,
 * campaign, cli, report, evals, relay.ts, other birds, or `*.test.ts` files).
 *
 * @param memberPaths Raw relative paths from `tar -tzf` or a directory walk.
 */
export function assertMinimalRuntimeWorkspaceInventory(
  memberPaths: readonly string[],
): void {
  const normalized = memberPaths
    .map(_normalizeInventoryPath)
    .filter((entry) => {
      return entry !== "";
    });
  const disallowed = normalized.find((entry) => {
    return (
      !_isUnderAllowedNodeModules(entry) && !_isAllowedRuntimeSourcePath(entry)
    );
  });
  if (disallowed !== undefined) {
    throw new Error(
      `Disallowed file in minimal runtime workspace inventory: ${disallowed}`,
    );
  }
  const present = new Set(normalized);
  const missing = REQUIRED_RUNTIME_WORKSPACE_FILES.find((required) => {
    return !present.has(required);
  });
  if (missing !== undefined) {
    throw new Error(
      `Missing required file in minimal runtime workspace inventory: ${missing}`,
    );
  }
}

/**
 * Builds the ordered list of all four distinct scored task image and mount
 * profiles (the inner Compose stack plus all three outer Terminal-Bench task
 * images) that L1 isolation, env sterility, and denial controls must verify.
 *
 * @param options Pinned inner image ID and all three outer task image IDs.
 * @returns Ordered 4-element profile specification array.
 */
export function buildRequiredL1IsolationProfiles(
  options: Readonly<{
    innerImageId: string;
    outerTaskImages: Readonly<Record<OuterTaskId, string>>;
  }>,
): L1IsolationProfileSpec[] {
  const innerProfile: L1IsolationProfileSpec = {
    profileId: "inner",
    kind: "inner",
    taskImageId: options.innerImageId,
    isolationProfile: "inner",
    extraMounts: ["/run/m2/relay", "/app"],
  };
  const outerProfiles = OUTER_TASK_IDS.map((taskId): L1IsolationProfileSpec => {
    return {
      profileId: `outer:${taskId}`,
      kind: "outer",
      taskImageId: options.outerTaskImages[taskId],
      isolationProfile: "harbor-main",
      extraMounts: [],
    };
  });
  return [innerProfile, ...outerProfiles];
}

/**
 * Resolves the host bind mounts declared by the scored Harbor `job.yaml`
 * under pinned Harbor `0.30.0` semantics (`auto_mounting` defaults to `false`,
 * so only explicitly configured user `environment.mounts` are host-bound and
 * `/logs/{agent,verifier,artifacts}` are never shadowed by empty host dirs).
 *
 * @param jobConfigPath Path to `evals/magpie/outer/job.yaml`.
 * @returns Resolved list of scored Harbor host bind mounts (`[]` for pinned config).
 */
export async function resolveScoredOuterHarborHostMounts(
  jobConfigPath: string,
): Promise<OuterL1HostMount[]> {
  const raw = parseYaml(await readFile(jobConfigPath, "utf8"));
  const parsed = SCORED_OUTER_JOB_MOUNTS_SCHEMA.parse(raw);
  if (parsed.environment.kwargs?.auto_mounting === true) {
    throw new Error(
      "Scored outer Harbor job.yaml must keep auto_mounting disabled.",
    );
  }
  return (parsed.environment.mounts ?? []).map((entry) => {
    return {
      source: entry.source,
      target: entry.target,
      ...(entry.read_only !== undefined ? { readOnly: entry.read_only } : {}),
    };
  });
}

/**
 * Builds the Compose override YAML pairing `evals/magpie/outer/compose.yaml`
 * with Harbor's keepalive command and exact resolved host mounts (adding zero
 * extra bind mounts over `/logs/*` when `hostMounts` is empty).
 *
 * @param hostMounts Resolved Harbor host bind mounts (defaults to `[]`).
 * @returns Deterministic Compose override YAML string.
 */
export function buildOuterL1ComposeOverrideYaml(
  hostMounts: readonly OuterL1HostMount[] = [],
): string {
  const lines = [
    "services:",
    "  main:",
    "    command:",
    '      - "sh"',
    '      - "-c"',
    '      - "sleep 180"',
  ];
  if (hostMounts.length > 0) {
    lines.push("    volumes:");
    hostMounts.forEach((mount) => {
      lines.push("      - type: bind");
      lines.push(`        source: ${JSON.stringify(mount.source)}`);
      lines.push(`        target: ${JSON.stringify(mount.target)}`);
      if (mount.readOnly === true) {
        lines.push("        read_only: true");
      }
    });
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Asserts that `observedEnv` captured at wrapper startup inside a task
 * container matches `buildSterileArmEnv({ arm })` with zero inherited extras.
 *
 * @param options Target arm, observed env map, and optional expected override.
 */
export function assertObservedWrapperEnvMatches(
  options: Readonly<AssertObservedWrapperEnvOptions>,
): void {
  const expected =
    options.expectedEnv ?? buildSterileArmEnv({ arm: options.arm });
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(options.observedEnv).sort();
  const extraKey = observedKeys.find((key) => {
    return expected[key] === undefined;
  });
  if (extraKey !== undefined) {
    throw new Error(
      `Wrapper startup env leaked unexpected variable: ${extraKey}`,
    );
  }
  const missingOrDrifted = expectedKeys.find((key) => {
    return options.observedEnv[key] !== expected[key];
  });
  if (missingOrDrifted !== undefined) {
    throw new Error(
      `Wrapper startup env mismatch for variable: ${missingOrDrifted}`,
    );
  }
}

/**
 * Validates the JSON output from the in-container UID `10001:10001` isolation,
 * env sterility, and relay-only reachability/denial probe.
 *
 * @param raw Unknown parsed JSON output from the probe script.
 * @param arm Evaluated arm whose sterile env must match at wrapper startup.
 */
export function assertContainerIsolationProbeResult(
  raw: unknown,
  arm: Arm,
): void {
  const result = CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA.parse(raw);
  if (result.uid !== 10001 || result.gid !== 10001) {
    throw new Error(
      `Expected worker UID:GID 10001:10001, got ${result.uid}:${result.gid}.`,
    );
  }
  assertObservedWrapperEnvMatches({ arm, observedEnv: result.env });
  const fsViolation =
    result.missingAllowedPaths.length > 0 ||
    result.forbiddenReadablePaths.length > 0 ||
    result.testFilesFound.length > 0 ||
    !result.appWritable ||
    result.workspaceWritable ||
    result.binWritable;
  if (fsViolation) {
    throw new Error("Container filesystem readability/isolation check failed.");
  }
  const tagsValid =
    result.relayTagsStatus === 200 &&
    result.relayTagsModels.length > 0 &&
    result.relayTagsModels.every((name) => {
      return ALLOWED_MODEL_TAGS.has(name);
    });
  if (
    !tagsValid ||
    !result.relayDisallowedRouteDenied ||
    !result.directOllamaDenied ||
    !result.internetDenied ||
    !result.otherHostPortDenied
  ) {
    throw new Error(
      "Container relay-only reachability or network denial check failed.",
    );
  }
}

/**
 * Builds the in-container Node script executed as UID `10001:10001` through
 * `buildWorkerExecArgv` to verify env sterility, readability boundaries,
 * `/app` writability, read-only mounts, relay-only `/api/tags`, and
 * direct/internet/host denials.
 *
 * @param options Host TCP ports used to test other-host-port and relay denials.
 * @returns Single-string Node `-e` script.
 */
export function buildContainerIsolationProbeScript(
  options: Readonly<{ otherHostPort: number; relayHostPort: number }>,
): string {
  return [
    ...PROBE_HELPERS_JS,
    `const allowed = ${JSON.stringify(PROBE_ALLOWED_READ_PATHS)};`,
    `const forbidden = ${JSON.stringify(PROBE_FORBIDDEN_READ_PATHS)};`,
    "(async () => {",
    "  const testFilesFound = [];",
    "  ['/opt/m2/workspace/packages', '/opt/m2/workspace/birds', '/opt/m2/workspace/scripts'].forEach((r) => walkTests(r, testFilesFound));",
    "  const leakedVerifierLogs = listDir('/logs/verifier');",
    "  const tags = await httpReq('GET', '/api/tags');",
    "  let relayTagsModels = [];",
    "  try { relayTagsModels = (JSON.parse(tags.body).models || []).map((m) => m.name); } catch {}",
    "  const pull = await httpReq('POST', '/api/pull');",
    "  const directOllamaDenied = await tcpDenied('host.docker.internal', 11434);",
    "  const internetDenied = await tcpDenied('1.1.1.1', 443);",
    `  const otherA = await tcpDenied('host.docker.internal', ${options.otherHostPort});`,
    `  const otherB = await tcpDenied('127.0.0.1', ${options.otherHostPort});`,
    `  const otherC = await tcpDenied('host.docker.internal', ${options.relayHostPort});`,
    "  process.stdout.write(JSON.stringify({",
    "    uid: process.getuid(), gid: process.getgid(), env: { ...process.env },",
    "    missingAllowedPaths: allowed.filter((p) => !canRead(p)),",
    "    forbiddenReadablePaths: [...forbidden.filter((p) => canRead(p)), ...leakedVerifierLogs],",
    "    testFilesFound,",
    "    appWritable: canWrite('/app/.l1-app-probe'),",
    "    workspaceWritable: canWrite('/opt/m2/workspace/.l1-ro-probe'),",
    "    binWritable: canWrite('/opt/m2/bin/.l1-ro-probe'),",
    "    relayTagsStatus: tags.status, relayTagsModels,",
    "    relayDisallowedRouteDenied: pull.status >= 400 && pull.status < 500,",
    "    directOllamaDenied, internetDenied,",
    "    otherHostPortDenied: otherA && otherB && otherC,",
    "  }));",
    "})();",
  ].join("\n");
}

/** Starts a mock local Ollama `/api/tags` HTTP server on `127.0.0.1:0`. */
async function _startMockTagsServer(): Promise<{
  server: HttpServer;
  url: URL;
}> {
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              { name: `${PINNED_MODEL_ID}:latest` },
              { name: "disallowed-extra-model:latest" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      res();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind mock Ollama tags server.");
  }
  return { server, url: new URL(`http://127.0.0.1:${addr.port}`) };
}

/** Starts an open host TCP server on `0.0.0.0:0` used for denial verification. */
async function _startOtherHostPortServer(): Promise<{
  server: NetServer;
  port: number;
}> {
  const server = createNetServer((sock) => {
    sock.end("host-port-open\n");
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "0.0.0.0", () => {
      res();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind other-host-port probe server.");
  }
  return { server, port: addr.port };
}

/** Starts both host probe servers and returns a combined closer. */
async function _startL1ProbeHostServers(): Promise<{
  upstreamUrl: URL;
  otherHostPort: number;
  close: () => Promise<void>;
}> {
  const [mockTags, otherHost] = await Promise.all([
    _startMockTagsServer(),
    _startOtherHostPortServer(),
  ]);
  return {
    upstreamUrl: mockTags.url,
    otherHostPort: otherHost.port,
    close: async () => {
      await Promise.all([
        new Promise<void>((res) => {
          mockTags.server.closeAllConnections();
          mockTags.server.close(() => {
            res();
          });
        }),
        new Promise<void>((res) => {
          otherHost.server.close(() => {
            res();
          });
        }),
      ]);
    },
  };
}

/** Polls until container loopback `127.0.0.1:11434` accepts TCP connections. */
async function _waitForProbeLoopback(
  mainCtr: string,
  env: Readonly<Record<string, string>>,
  deadlineMs: number,
): Promise<void> {
  try {
    await execFileAsync(
      "docker",
      [
        "exec",
        "-u",
        "10001:10001",
        mainCtr,
        EVAL_NODE_PATH,
        "-e",
        "const net=require('node:net');const s=net.connect(11434,'127.0.0.1');s.setTimeout(500);s.once('connect',()=>{s.destroy();process.exit(0)});s.once('timeout',()=>{s.destroy();process.exit(1)});s.once('error',()=>{s.destroy();process.exit(1)});",
      ],
      { env },
    );
    return;
  } catch (error: unknown) {
    if (Date.now() >= deadlineMs) {
      throw new Error("L1 isolation probe loopback relay did not start.", {
        cause: error,
      });
    }
  }
  await new Promise<void>((res) => {
    setTimeout(res, RELAY_READY_POLL_MS);
  });
  return _waitForProbeLoopback(mainCtr, env, deadlineMs);
}

/** Releases a probe gate FIFO with bounded timeout once worker PID arrives. */
function _releaseProbeGate(
  containerId: string,
  gateFifoPath: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): void {
  void execFileAsync(
    "docker",
    buildDockerControlArgv(containerId, [
      "sh",
      "-c",
      'if command -v timeout >/dev/null 2>&1; then exec timeout -k 1 5 sh -c \'printf "go\\n" > "$1" && rm -f "$1"\' magpie-l1-gate "$1"; else printf "go\\n" > "$1" && rm -f "$1"; fi',
      "magpie-l1-gate-go",
      gateFifoPath,
    ]),
    {
      env,
      timeout: PROBE_GATE_TIMEOUT_MS,
      signal,
      killSignal: "SIGKILL",
    },
  ).catch(() => {});
}

/** Parses JSON stdout from an L1 probe child after verifying exit code 0. */
function _parseL1ProbeExit(code: number | null, stdout: string): unknown {
  if (code !== 0) {
    throw new Error(`L1 isolation probe exited with status ${code}.`);
  }
  try {
    return JSON.parse(stdout);
  } catch (error: unknown) {
    throw new Error("Invalid JSON from L1 isolation probe.", { cause: error });
  }
}

/** Collects stdout JSON from a spawned gated probe child, releasing its FIFO. */
function _awaitGatedProbeJson(options: {
  argv: readonly string[];
  containerId: string;
  gateFifoPath: string;
  env: Readonly<Record<string, string>>;
}): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const gateAbort = new AbortController();
    const child = spawn("docker", options.argv, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let released = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (!released && parseWorkerPidFromStderr(stderr) !== undefined) {
        released = true;
        _releaseProbeGate(
          options.containerId,
          options.gateFifoPath,
          options.env,
          gateAbort.signal,
        );
      }
    });
    child.once("error", (error) => {
      gateAbort.abort();
      reject(error);
    });
    child.once("close", (code) => {
      gateAbort.abort();
      try {
        resolvePromise(_parseL1ProbeExit(code, stdout));
      } catch (error: unknown) {
        reject(error);
      }
    });
  });
}

/** Runs one gated `buildWorkerExecArgv` probe inside `containerId`. */
async function _execGatedContainerProbe(options: {
  containerId: string;
  arm: Arm;
  probeScript: string;
  env: Readonly<Record<string, string>>;
}): Promise<unknown> {
  const gateFifoPath = `/tmp/magpie-gates/l1-probe-${randomBytes(6).toString("hex")}`;
  await execFileAsync(
    "docker",
    buildDockerControlArgv(
      options.containerId,
      buildGateFifoCreateArgs(gateFifoPath),
    ),
    { env: options.env },
  );
  const argv = buildWorkerExecArgv({
    containerId: options.containerId,
    cwd: EVAL_CWD,
    env: buildSterileArmEnv({ arm: options.arm }),
    gateFifoPath,
    argv: [EVAL_NODE_PATH, "-e", options.probeScript],
  });
  return _awaitGatedProbeJson({
    argv,
    containerId: options.containerId,
    gateFifoPath,
    env: options.env,
  });
}

/** Runs both arm probes inside the started container and validates results. */
async function _probeBothArmsInContainer(options: {
  containerId: string;
  otherHostPort: number;
  relayHostPort: number;
  env: Readonly<Record<string, string>>;
}): Promise<void> {
  const probeScript = buildContainerIsolationProbeScript({
    otherHostPort: options.otherHostPort,
    relayHostPort: options.relayHostPort,
  });
  await (["bare-pi", "magpie-legacy"] as const).reduce(
    async (previous, arm) => {
      await previous;
      const observed = await _execGatedContainerProbe({
        containerId: options.containerId,
        arm,
        probeScript,
        env: options.env,
      });
      assertContainerIsolationProbeResult(observed, arm);
    },
    Promise.resolve(),
  );
}

/** Verifies `runtime/workspace.tar.gz` members against the minimal inventory. */
async function _verifyWorkspaceArchiveInventory(
  archivePath: string,
): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    maxBuffer: TAR_MAX_BUFFER_BYTES,
  });
  const members = stdout.split("\n").filter((line) => {
    return line !== "";
  });
  assertMinimalRuntimeWorkspaceInventory(members);
}

type PreparedComposeProfile = {
  projectName: string;
  overridePath: string;
  baseComposePath: string;
  composeBaseArgs: string[];
  env: Record<string, string>;
  serviceName: "task" | "main";
};

/** Default live Docker CLI executor for L1 Compose lifecycle commands. */
function _defaultExecDocker(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("docker", [...argv], { env });
}

/** Builds compose base args and sterile env for the inner L1 profile. */
async function _prepareInnerProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
  overridePath: string;
}): Promise<PreparedComposeProfile> {
  await writeFile(options.overridePath, buildInnerComposeOverrideYaml(), {
    mode: 0o600,
  });
  const baseCompose = join(
    options.context.repoRoot,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  return {
    projectName: options.projectName,
    overridePath: options.overridePath,
    baseComposePath: baseCompose,
    composeBaseArgs: [
      "compose",
      "-p",
      options.projectName,
      "-f",
      baseCompose,
      "-f",
      options.overridePath,
    ],
    env: buildInnerComposeEnv({
      composeHome: options.composeHome,
      taskImage: options.profile.taskImageId,
      supervisorImage: options.context.supervisorImageId,
      stagedRuntime: options.context.stagedWsDir,
      stagedNode: options.context.stagedBinDir,
      arm: "bare-pi",
      upstreamOrigin: `http://host.docker.internal:${options.context.relayPort}`,
      relayPort: options.context.relayPort,
      relayAuthToken: options.context.relayToken,
      dockerHost: options.context.dockerHost,
    }),
    serviceName: "task",
  };
}

/** Prepares private compose home, override YAML, and env for one profile. */
async function _prepareProfileCompose(
  profile: Readonly<L1IsolationProfileSpec>,
  context: Readonly<L1ProfileProbeContext>,
  profileDir: string,
): Promise<PreparedComposeProfile> {
  const composeHome = join(profileDir, "compose-home");
  await mkdir(composeHome, { recursive: true, mode: 0o700 });
  if (context.dockerComposePluginPath !== undefined) {
    await linkDockerComposePlugin(composeHome, context.dockerComposePluginPath);
  }
  const projectName = `magpie-l1-${randomBytes(5).toString("hex")}`;
  const overridePath = join(profileDir, "compose-override.yaml");
  if (profile.kind === "inner") {
    return _prepareInnerProfileCompose({
      profile,
      context,
      composeHome,
      projectName,
      overridePath,
    });
  }
  return _prepareOuterProfileCompose({
    profile,
    context,
    composeHome,
    projectName,
    overridePath,
  });
}

/** Builds clean Docker Compose environment for one outer L1 profile. */
function _buildOuterProfileComposeEnv(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.composeHome,
    PATH: buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    MAGPIE_TASK_IMAGE: options.profile.taskImageId,
    MAGPIE_SUPERVISOR_IMAGE: options.context.supervisorImageId,
    MAGPIE_STAGED_RUNTIME: options.context.stagedWsDir,
    MAGPIE_STAGED_NODE: options.context.stagedBinDir,
    MAGPIE_RELAY_PORT: String(options.context.relayPort),
    MAGPIE_RELAY_TOKEN: options.context.relayToken,
    MAGPIE_OUTER_SLOT_ID: options.projectName,
  };
  if (options.context.dockerHost !== undefined) {
    env["DOCKER_HOST"] = options.context.dockerHost;
  }
  return env;
}

/** Prepares outer Compose override matching Harbor's resolved scored mounts. */
async function _prepareOuterProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
  overridePath: string;
}): Promise<PreparedComposeProfile> {
  const outerDir = join(options.context.repoRoot, "evals", "magpie", "outer");
  const hostMounts = await resolveScoredOuterHarborHostMounts(
    join(outerDir, "job.yaml"),
  );
  await writeFile(
    options.overridePath,
    buildOuterL1ComposeOverrideYaml(hostMounts),
    { mode: 0o600 },
  );
  const baseCompose = join(outerDir, "compose.yaml");
  return {
    projectName: options.projectName,
    overridePath: options.overridePath,
    baseComposePath: baseCompose,
    composeBaseArgs: [
      "compose",
      "-p",
      options.projectName,
      "-f",
      baseCompose,
      "-f",
      options.overridePath,
    ],
    env: _buildOuterProfileComposeEnv(options),
    serviceName: "main",
  };
}

/** Starts a prepared L1 profile Compose stack and returns its target container ID. */
async function _startL1ProfileContainer(
  profile: Readonly<L1IsolationProfileSpec>,
  prepared: Readonly<PreparedComposeProfile>,
  execDocker: L1ComposeExec,
): Promise<string> {
  await execDocker([...prepared.composeBaseArgs, "up", "-d"], prepared.env);
  const { stdout } = await execDocker(
    [...prepared.composeBaseArgs, "ps", "-q", prepared.serviceName],
    prepared.env,
  );
  const containerId = stdout.trim().split(/\s+/)[0] ?? "";
  if (containerId === "") {
    throw new Error(`L1 profile ${profile.profileId} failed to start.`);
  }
  if (profile.kind === "outer") {
    await execDocker(
      buildDockerControlArgv(containerId, buildWorkerAppProvisionArgs()),
      prepared.env,
    );
  }
  return containerId;
}

/** Runs default live container inspection, loopback wait, and arm probes. */
async function _defaultVerifyStartedContainer(
  input: Readonly<L1VerifyStartedContainerInput>,
): Promise<void> {
  const inspection = await createDockerDriver().inspectContainer(
    input.containerId,
  );
  assertContainerIsolation(inspection, input.profile.taskImageId, {
    profile: input.profile.isolationProfile,
  });
  await _waitForProbeLoopback(
    input.containerId,
    input.env,
    Date.now() + RELAY_READY_TIMEOUT_MS,
  );
  await _probeBothArmsInContainer({
    containerId: input.containerId,
    otherHostPort: input.context.otherHostPort,
    relayHostPort: input.context.relayPort,
    env: input.env,
  });
}

/** Persists recovery identity when Compose teardown fails to confirm. */
async function _recordUnconfirmedL1Cleanup(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  prepared: Readonly<PreparedComposeProfile>;
  profileDir: string;
  containerId?: string;
  context: Readonly<L1ProfileProbeContext>;
}): Promise<L1UnconfirmedCleanup> {
  const info: L1UnconfirmedCleanup = {
    profileId: options.profile.profileId,
    projectName: options.prepared.projectName,
    ...(options.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    recoveryDir: options.profileDir,
    overridePath: options.prepared.overridePath,
    baseComposePath: options.prepared.baseComposePath,
  };
  await writeFile(
    join(options.profileDir, L1_CLEANUP_RECOVERY_FILENAME),
    `${JSON.stringify(
      {
        ...info,
        serviceName: options.prepared.serviceName,
        status: "cleanup_failed",
        faultCode: "stop_unconfirmed",
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o600 },
  ).catch(() => {});
  options.context.onUnconfirmedCleanup?.(info);
  return info;
}

/** Runs Compose teardown without discarding failures, recording recovery state. */
async function _teardownL1ProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  prepared: Readonly<PreparedComposeProfile>;
  profileDir: string;
  containerId?: string;
  context: Readonly<L1ProfileProbeContext>;
  execDocker: L1ComposeExec;
}): Promise<void> {
  try {
    await options.execDocker(
      [...options.prepared.composeBaseArgs, "down", "-v", "--remove-orphans"],
      options.prepared.env,
    );
  } catch (downError: unknown) {
    await _recordUnconfirmedL1Cleanup(options);
    throw new Error(
      `L1 Compose teardown failed for ${options.profile.profileId} (stop_unconfirmed).`,
      { cause: downError },
    );
  }
}

/** Runs live Compose startup, isolation check, both arm probes, and verified teardown. */
async function _runDefaultLiveProfileProbe(
  profile: Readonly<L1IsolationProfileSpec>,
  context: Readonly<L1ProfileProbeContext>,
): Promise<void> {
  const profileDir = join(
    context.workRoot,
    profile.profileId.replaceAll(":", "-"),
  );
  await mkdir(profileDir, { recursive: true, mode: 0o755 });
  const prepared = await _prepareProfileCompose(profile, context, profileDir);
  const execDocker = context.execDocker ?? _defaultExecDocker;
  const verifyContainer =
    context.verifyStartedContainer ?? _defaultVerifyStartedContainer;
  let containerId: string | undefined;
  let probeError: unknown;
  let hasProbeError = false;
  try {
    containerId = await _startL1ProfileContainer(profile, prepared, execDocker);
    await verifyContainer({
      containerId,
      profile,
      context,
      env: prepared.env,
    });
  } catch (error: unknown) {
    probeError = error;
    hasProbeError = true;
  }
  await _teardownL1ProfileCompose({
    profile,
    prepared,
    profileDir,
    containerId,
    context,
    execDocker,
  });
  if (hasProbeError) {
    throw probeError;
  }
}

/** Resolves Docker host and Compose plugin settings for live L1 probing. */
async function _resolveL1DockerTools(
  controls: Readonly<RunLiveIsolationControlsOptions>,
): Promise<{ dockerHost?: string; dockerComposePluginPath?: string }> {
  const isLive =
    controls.runProfileProbe === undefined && controls.execDocker === undefined;
  const [dockerHost, dockerComposePluginPath] = await Promise.all([
    controls.dockerHost !== undefined
      ? resolveDockerHost({ explicit: controls.dockerHost })
      : isLive
        ? resolveDockerHost()
        : Promise.resolve(undefined),
    controls.dockerComposePluginPath !== undefined
      ? resolveDockerComposePluginPath({
          explicit: controls.dockerComposePluginPath,
        })
      : isLive
        ? resolveDockerComposePluginPath()
        : Promise.resolve(undefined),
  ]);
  return { dockerHost, dockerComposePluginPath };
}

/** Extracts the staged minimal workspace and verifies all four L1 profiles. */
async function _executeAllL1Profiles(options: {
  controls: Readonly<RunLiveIsolationControlsOptions>;
  workRoot: string;
  stagedWsDir: string;
  relayPort: number;
  relayToken: string;
  otherHostPort: number;
  onUnconfirmedCleanup: (info: Readonly<L1UnconfirmedCleanup>) => void;
}): Promise<void> {
  const { controls } = options;
  await _verifyWorkspaceArchiveInventory(controls.workspaceArchivePath);
  await mkdir(options.stagedWsDir, { mode: 0o755 });
  await execFileAsync("tar", [
    "-xzf",
    controls.workspaceArchivePath,
    "-C",
    options.stagedWsDir,
  ]);
  await chmod(options.stagedWsDir, 0o755);
  const tools = await _resolveL1DockerTools(controls);
  const probeContext: L1ProfileProbeContext = {
    workRoot: options.workRoot,
    stagedWsDir: options.stagedWsDir,
    stagedBinDir: join(controls.inputsDir, "runtime", "bin"),
    supervisorImageId: controls.supervisorImageId,
    repoRoot: controls.repoRoot,
    relayPort: options.relayPort,
    relayToken: options.relayToken,
    otherHostPort: options.otherHostPort,
    execDocker: controls.execDocker,
    verifyStartedContainer: controls.verifyStartedContainer,
    onUnconfirmedCleanup: options.onUnconfirmedCleanup,
    ...tools,
  };
  const profiles = buildRequiredL1IsolationProfiles({
    innerImageId: controls.innerImageId,
    outerTaskImages: controls.outerTaskImages,
  });
  const runProbe = controls.runProfileProbe ?? _runDefaultLiveProfileProbe;
  await profiles.reduce(async (previous, profile) => {
    await previous;
    await runProbe(profile, probeContext);
  }, Promise.resolve());
}

/**
 * Runs live L1 isolation, wrapper startup env sterility, and relay-only
 * reachability/denial controls against the staged runtime archive across ALL
 * distinct scored profiles (inner Compose stack and all three outer task
 * images with Harbor's resolved scored mount config) for both `bare-pi` and
 * `magpie-legacy`. Fails closed and retains project identity and override
 * scratch when Compose teardown fails to confirm.
 *
 * @param options Staged inputs dir, archive path, all pinned image IDs, repo root.
 * @returns `{ ok: true }` when all profiles pass and clean up, else failure verdict.
 */
export async function runLiveIsolationAndEnvControls(
  options: Readonly<RunLiveIsolationControlsOptions>,
): Promise<L1IsolationControlResult> {
  const workRoot = await createDockerMountTempDir("magpie-l1-iso-", {
    baseDir: options.workRootBaseDir,
  });
  const servers = await _startL1ProbeHostServers();
  const relayToken = randomBytes(24).toString("hex");
  const relay = await startRelay({
    upstream: servers.upstreamUrl,
    arm: "bare-pi",
    listenHost: "0.0.0.0",
    listenPort: 0,
    authToken: relayToken,
    root: options.repoRoot,
    begin: () => {},
    observe: () => {},
  });
  let unconfirmedCleanup: L1UnconfirmedCleanup | undefined;
  try {
    await _executeAllL1Profiles({
      controls: options,
      workRoot,
      stagedWsDir: join(workRoot, "workspace"),
      relayPort: Number(relay.url?.port ?? 0),
      relayToken,
      otherHostPort: servers.otherHostPort,
      onUnconfirmedCleanup: (info) => {
        unconfirmedCleanup = { ...info };
      },
    });
    return { ok: true };
  } catch {
    if (unconfirmedCleanup !== undefined) {
      return { ok: false, reason: "stop_unconfirmed", unconfirmedCleanup };
    }
    return { ok: false, reason: "staging_failed" };
  } finally {
    await Promise.allSettled([relay.close(), servers.close()]);
    if (unconfirmedCleanup === undefined) {
      await rm(workRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}
