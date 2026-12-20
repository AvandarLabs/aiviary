import { buildSterileArmEnv } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import {
  ALLOWED_MODEL_TAGS,
  type AssertObservedWrapperEnvOptions,
  CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA,
  type L1IsolationProfileSpec,
  type OuterTaskId,
  REQUIRED_RUNTIME_WORKSPACE_FILES,
} from "./l1Types.ts";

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
  "const tcpDenied = (host, port) => new Promise((resolvePromise) => {",
  "  let done = false; const finish = (v) => { if (!done) { done = true; resolvePromise(v); } };",
  "  const s = net.connect({ host, port }); s.setTimeout(1000);",
  "  s.once('connect', () => { s.destroy(); finish(false); });",
  "  s.once('timeout', () => { s.destroy(); finish(true); });",
  "  s.once('error', () => { s.destroy(); finish(true); });",
  "});",
  "const httpReq = (method, p) => new Promise((resolvePromise) => {",
  "  const req = http.request({ host: '127.0.0.1', port: 11434, method, path: p, timeout: 3000 }, (r) => {",
  "    let body = ''; r.on('data', (c) => { body += c.toString('utf8'); });",
  "    r.on('end', () => resolvePromise({ status: r.statusCode || 0, body }));",
  "  });",
  "  req.on('timeout', () => { req.destroy(); resolvePromise({ status: 0, body: '' }); });",
  "  req.on('error', () => resolvePromise({ status: 0, body: '' }));",
  "  req.end();",
  "});",
] as const;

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
    .map((rawPath) => {
      const trimmed = rawPath.replace(/^\.\/+/, "").replace(/\/+$/, "");
      return trimmed === "." ? "" : trimmed;
    })
    .filter((entry) => {
      return entry !== "";
    });
  const disallowed = normalized.find((entry) => {
    const inAllowedNodeModules = ALLOWED_NODE_MODULES_PREFIXES.some(
      (prefix) => {
        return entry === prefix || entry.startsWith(`${prefix}/`);
      },
    );
    return !inAllowedNodeModules && !_isAllowedRuntimeSourcePath(entry);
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
  const hasFsViolation =
    result.missingAllowedPaths.length > 0 ||
    result.forbiddenReadablePaths.length > 0 ||
    result.testFilesFound.length > 0 ||
    !result.appWritable ||
    result.workspaceWritable ||
    result.binWritable;
  if (hasFsViolation) {
    throw new Error("Container filesystem readability/isolation check failed.");
  }
  const areTagsValid =
    result.relayTagsStatus === 200 &&
    result.relayTagsModels.length > 0 &&
    result.relayTagsModels.every((name) => {
      return ALLOWED_MODEL_TAGS.has(name);
    });
  if (
    !areTagsValid ||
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
