import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { Server as NetServer } from "node:net";
import { promisify } from "node:util";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_NODE_PATH,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  assertContainerIsolation,
  buildDockerControlArgv,
  buildGateFifoCreateArgs,
  buildWorkerExecArgv,
  createDockerDriver,
  parseWorkerPidFromStderr,
} from "../supervisor/docker.ts";
import {
  assertContainerIsolationProbeResult,
  buildContainerIsolationProbeScript,
} from "./l1Inventory.ts";
import {
  type L1VerifyStartedContainerInput,
  PINNED_MODEL_ID,
} from "./l1Types.ts";

const execFileAsync = promisify(execFile);
const RELAY_READY_POLL_MS = 100;
const RELAY_READY_TIMEOUT_MS = 10_000;
const PROBE_GATE_TIMEOUT_MS = 5_000;

/** Starts a mock local Ollama `/api/tags` HTTP server on `127.0.0.1:0`. */
async function _startMockTagsServer(): Promise<{
  server: HttpServer;
  url: URL;
}> {
  const server = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url === "/api/tags") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            models: [
              { name: `${PINNED_MODEL_ID}:latest` },
              { name: "disallowed-extra-model:latest" },
            ],
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind mock Ollama tags server.");
  }
  return { server, url: new URL(`http://127.0.0.1:${address.port}`) };
}

/** Starts an open host TCP server on `0.0.0.0:0` for denial verification. */
async function _startOtherHostPortServer(): Promise<{
  server: NetServer;
  port: number;
}> {
  const server = createNetServer((socket) => {
    socket.end("host-port-open\n");
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "0.0.0.0", () => {
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind other-host-port probe server.");
  }
  return { server, port: address.port };
}

/** Starts both host probe servers and returns a combined closer. */
export async function startL1ProbeHostServers(): Promise<{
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
        new Promise<void>((resolvePromise) => {
          mockTags.server.closeAllConnections();
          mockTags.server.close(() => {
            resolvePromise();
          });
        }),
        new Promise<void>((resolvePromise) => {
          otherHost.server.close(() => {
            resolvePromise();
          });
        }),
      ]);
    },
  };
}

/** Polls until container loopback `127.0.0.1:11434` accepts TCP connections. */
async function _waitForProbeLoopback(
  containerId: string,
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
        containerId,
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
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, RELAY_READY_POLL_MS);
  });
  return _waitForProbeLoopback(containerId, env, deadlineMs);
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

/** Collects stdout JSON from a spawned gated probe child, releasing FIFO. */
function _awaitGatedProbeJson(options: {
  argv: readonly string[];
  containerId: string;
  gateFifoPath: string;
  env: Readonly<Record<string, string>>;
}): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const gateAbort = new AbortController();
    const child = spawn("docker", options.argv, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let isReleased = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (!isReleased && parseWorkerPidFromStderr(stderr) !== undefined) {
        isReleased = true;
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
      rejectPromise(error);
    });
    child.once("close", (code) => {
      gateAbort.abort();
      try {
        resolvePromise(_parseL1ProbeExit(code, stdout));
      } catch (error: unknown) {
        rejectPromise(error);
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
  for (const arm of ["bare-pi", "magpie-legacy"] as const) {
    const observed = await _execGatedContainerProbe({
      containerId: options.containerId,
      arm,
      probeScript,
      env: options.env,
    });
    assertContainerIsolationProbeResult(observed, arm);
  }
}

/** Runs default live container inspection, loopback wait, and arm probes. */
export async function defaultVerifyStartedContainer(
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
