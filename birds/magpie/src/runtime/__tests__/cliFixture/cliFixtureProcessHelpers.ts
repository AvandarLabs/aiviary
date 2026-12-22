import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  DEFAULT_AVAILABLE_MEMORY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAGPIE_MAIN_PATH,
} from "./cliFixture.constants.ts";
import type {
  ArmProcessTimeoutOptions,
  CliPtyOptions,
  FixtureRuntime,
  PreloadConfig,
  RunCliOptions,
  RunCliResult,
  SpawnProcessOptions,
  SpawnProcessOutcome,
} from "./cliFixture.types.ts";
import {
  buildPreloadHref,
  readSpawnRecords,
} from "./cliFixturePreloadHelpers.ts";
import { resetServerState } from "./cliFixtureServerHelpers.ts";

const _PTY_DRIVER_PATH = fileURLToPath(
  new URL("../../../planning/__tests__/drivePlanningPty.py", import.meta.url),
);

const _TERMIOS_FLAGS_SCHEMA = z.object({
  iflag: z.number().int(),
  oflag: z.number().int(),
  cflag: z.number().int(),
  lflag: z.number().int(),
});

const _PTY_DRIVER_RESULT_SCHEMA = z.object({
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  termiosBefore: _TERMIOS_FLAGS_SCHEMA,
  termiosAfter: _TERMIOS_FLAGS_SCHEMA,
  termiosRestored: z.boolean(),
  stepsCompleted: z.number().int().nonnegative(),
  scriptError: z.string().nullable(),
});

type SpawnPtyProcessOptions = {
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  pty: Readonly<CliPtyOptions>;
  timeoutMs: number;
};

type WrapperPreloadConfigOptions = {
  logPath: string;
  preloadHref: string;
  ollamaPort: number;
  sinkPort: number;
  runOptions: Readonly<RunCliOptions>;
};

const SINK_PROBE_SCRIPT =
  'const res = await fetch("http://127.0.0.1:11434/api/tags", { redirect: "follow" }); if (!res.ok) { process.exitCode = 1; }';

/** Signals a detached POSIX process group or falls back to `child.kill()`. */
function _signalProcessGroup(
  options: Readonly<{
    child: ChildProcess;
    signal: NodeJS.Signals;
    isDetached: boolean;
  }>,
): void {
  const { child, signal, isDetached } = options;
  if (isDetached && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error: unknown) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ESRCH"
      ) {
        return;
      }
    }
  }
  child.kill(signal);
}

/** Attaches stdio capture and exit listeners to a spawned child process. */
function _awaitSpawnOutcome(
  options: Readonly<{
    child: ChildProcess;
    clearTimers: () => void;
    hasTimedOut: () => boolean;
  }>,
): Promise<SpawnProcessOutcome> {
  const { child, clearTimers, hasTimedOut } = options;
  return new Promise((resolvePromise, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimers();
      resolvePromise({
        code: code ?? undefined,
        signal: signal ?? undefined,
        timedOut: hasTimedOut(),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/** Builds the wrapper preload configuration for one execution. */
function _buildWrapperPreloadConfig(
  options: Readonly<WrapperPreloadConfigOptions>,
): PreloadConfig {
  const { runOptions } = options;
  const memoryUnavailable = runOptions.availableMemoryBytes === "unavailable";
  return {
    logPath: options.logPath,
    role: "wrapper",
    preloadHref: options.preloadHref,
    ollamaPort:
      runOptions.ollamaUnavailable === true ? undefined : options.ollamaPort,
    sinkPort: options.sinkPort,
    availableMemoryMode: memoryUnavailable ? "undefined" : "bytes",
    availableMemoryBytes: memoryUnavailable
      ? undefined
      : (runOptions.availableMemoryBytes ?? DEFAULT_AVAILABLE_MEMORY_BYTES),
    failMagpieReloadMarkerPath: runOptions.failMagpieReloadMarkerPath,
  };
}

/** Builds the child environment for one Magpie CLI run. */
function _buildCliRunEnv(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    envOverrides: Readonly<Record<string, string | undefined>> | undefined;
  }>,
): Record<string, string | undefined> {
  return {
    PATH: process.env["PATH"],
    HOME: options.runtime.home,
    USERPROFILE: options.runtime.home,
    MAGPIE_HOME: options.runtime.birdHome,
    ...options.envOverrides,
  };
}

/** Builds the wrapper preload configuration for the positive sink probe. */
function _buildSinkControlPreloadHref(
  options: Readonly<{ runtime: Readonly<FixtureRuntime>; logPath: string }>,
): string {
  const { runtime, logPath } = options;
  return buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref: runtime.preloadHref,
    ollamaPort: runtime.ollamaPort,
    sinkPort: runtime.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
  });
}

/** Installs the temporary 302 redirect handler for the sink control probe. */
function _installSinkRedirectHandler(runtime: Readonly<FixtureRuntime>): void {
  runtime.resetSinkHits();
  resetServerState({
    state: runtime.state,
    initialResident: runtime.defaultInitialResident,
    handlers: {
      tags: (_request, context) => {
        return {
          status: 302,
          headers: { location: `${context.sinkUrl}/positive-control` },
        };
      },
    },
  });
}

/** Attaches bounded `SIGTERM` then `SIGKILL` process-group timeout cleanup. */
export function armProcessTimeout(
  options: Readonly<ArmProcessTimeoutOptions>,
): () => void {
  let killTimer: NodeJS.Timeout | undefined;
  const timeoutTimer = setTimeout(() => {
    options.onTimeout();
    _signalProcessGroup({
      child: options.child,
      signal: "SIGTERM",
      isDetached: options.isDetached,
    });
    killTimer = setTimeout(() => {
      _signalProcessGroup({
        child: options.child,
        signal: "SIGKILL",
        isDetached: options.isDetached,
      });
      options.child.stdin?.destroy();
      options.child.stdout?.destroy();
      options.child.stderr?.destroy();
    }, 2000);
    killTimer.unref?.();
  }, options.timeoutMs);
  timeoutTimer.unref?.();
  return () => {
    clearTimeout(timeoutTimer);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
  };
}

/** Runs an async Node child process with bounded timeout and forced cleanup. */
export function runNodeProcess(
  options: Readonly<SpawnProcessOptions>,
): Promise<SpawnProcessOutcome> {
  const isDetached = process.platform !== "win32";
  const child = spawn(process.execPath, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    detached: isDetached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const clearTimers = armProcessTimeout({
    child,
    isDetached,
    timeoutMs: options.timeoutMs,
    onTimeout: () => {
      timedOut = true;
    },
  });
  child.stdin.on("error", () => {});
  const outcomePromise = _awaitSpawnOutcome({
    child,
    clearTimers,
    hasTimedOut: () => {
      return timedOut;
    },
  });
  child.stdin.end(options.input ?? "");
  return outcomePromise;
}

/** Builds JSON payload sent over stdin to `drivePlanningPty.py`. */
function _buildPtyDriverPayload(
  options: Readonly<SpawnPtyProcessOptions>,
): string {
  const env: Record<string, string | undefined> = {
    TERM: "xterm-256color",
    ...options.env,
  };
  return JSON.stringify({
    argv: [process.execPath, ...options.args],
    cwd: options.cwd,
    env,
    timeoutMs: options.timeoutMs,
    rows: options.pty.rows ?? 30,
    cols: options.pty.cols ?? 120,
    steps: options.pty.steps,
  });
}

/** Validates and converts `drivePlanningPty.py` JSON output into an outcome. */
function _parsePtyDriverOutcome(
  driverOutcome: Readonly<SpawnProcessOutcome>,
): SpawnProcessOutcome {
  if (driverOutcome.timedOut || driverOutcome.code !== 0) {
    throw new Error(
      `drivePlanningPty.py failed (code=${String(driverOutcome.code)}, timedOut=${String(driverOutcome.timedOut)}): ${driverOutcome.stderr}`,
    );
  }
  const parsed = _PTY_DRIVER_RESULT_SCHEMA.parse(
    JSON.parse(driverOutcome.stdout),
  );
  return {
    code: parsed.code ?? undefined,
    signal: (parsed.signal as NodeJS.Signals | null) ?? undefined,
    timedOut: parsed.timedOut,
    stdout: parsed.stdout,
    stderr: parsed.stderr,
    pty: {
      termiosBefore: parsed.termiosBefore,
      termiosAfter: parsed.termiosAfter,
      termiosRestored: parsed.termiosRestored,
      stepsCompleted: parsed.stepsCompleted,
      ...(parsed.scriptError !== null
        ? { scriptError: parsed.scriptError }
        : {}),
    },
  };
}

/** Runs an async Node child process inside a real POSIX PTY via Python 3. */
export async function runNodeProcessInPty(
  options: Readonly<SpawnPtyProcessOptions>,
): Promise<SpawnProcessOutcome> {
  const isDetached = process.platform !== "win32";
  const child = spawn("python3", ["-B", _PTY_DRIVER_PATH], {
    cwd: options.cwd,
    env: { PATH: process.env["PATH"] },
    detached: isDetached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const clearTimers = armProcessTimeout({
    child,
    isDetached,
    timeoutMs: options.timeoutMs + 5_000,
    onTimeout: () => {
      timedOut = true;
    },
  });
  child.stdin.on("error", () => {});
  const outcomePromise = _awaitSpawnOutcome({
    child,
    clearTimers,
    hasTimedOut: () => {
      return timedOut;
    },
  });
  child.stdin.end(_buildPtyDriverPayload(options));
  return _parsePtyDriverOutcome(await outcomePromise);
}

/** Dispatches one controlled CLI invocation over pipe or real PTY. */
function _dispatchCliTransport(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    runOptions: Readonly<RunCliOptions>;
    importHref: string;
  }>,
): Promise<SpawnProcessOutcome> {
  const { runtime, runOptions, importHref } = options;
  const nodeArgs = [
    "--import",
    importHref,
    MAGPIE_MAIN_PATH,
    ...runOptions.args,
  ];
  const childEnv = _buildCliRunEnv({ runtime, envOverrides: runOptions.env });
  const timeoutMs = runOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return runOptions.pty !== undefined
    ? runNodeProcessInPty({
        args: nodeArgs,
        cwd: runtime.project,
        env: childEnv,
        pty: runOptions.pty,
        timeoutMs,
      })
    : runNodeProcess({
        args: nodeArgs,
        cwd: runtime.project,
        env: childEnv,
        input: runOptions.input,
        timeoutMs,
      });
}

/** Executes one controlled Magpie CLI run against `runtime`. */
export async function executeCliRun(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    runOptions: Readonly<RunCliOptions>;
  }>,
): Promise<RunCliResult> {
  const { runtime, runOptions } = options;
  const logPath = join(runtime.root, `spawns-${runtime.nextRunId()}.jsonl`);
  await writeFile(logPath, "", "utf8");
  runtime.resetSinkHits();
  resetServerState({
    state: runtime.state,
    initialResident:
      runOptions.initialResident ?? runtime.defaultInitialResident,
    handlers: runOptions.handlers ?? runtime.defaultHandlers,
  });
  const importHref = buildPreloadHref(
    _buildWrapperPreloadConfig({
      logPath,
      preloadHref: runtime.preloadHref,
      ollamaPort: runtime.ollamaPort,
      sinkPort: runtime.sinkPort,
      runOptions,
    }),
  );
  const outcome = await _dispatchCliTransport({
    runtime,
    runOptions,
    importHref,
  });
  const spawns = await readSpawnRecords(logPath);
  return {
    ...outcome,
    spawns,
    requests: [...runtime.state.requests],
    chatRequests: [...runtime.state.chatRequests],
    unexpectedRequests: [...runtime.state.unexpectedRequests],
    sinkHits: runtime.getSinkHits(),
  };
}

/** Runs an independent redirect-following probe to prove sink reachability. */
export async function verifySinkControl(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    resetFixture: () => void;
  }>,
): Promise<number> {
  const { runtime, resetFixture } = options;
  const logPath = join(
    runtime.root,
    `sink-control-${runtime.nextRunId()}.jsonl`,
  );
  await writeFile(logPath, "", "utf8");
  _installSinkRedirectHandler(runtime);
  try {
    const outcome = await runNodeProcess({
      args: [
        "--import",
        _buildSinkControlPreloadHref({ runtime, logPath }),
        "--input-type=module",
        "--eval",
        SINK_PROBE_SCRIPT,
      ],
      cwd: runtime.project,
      env: { PATH: process.env["PATH"], HOME: runtime.home },
      input: "",
      timeoutMs: 10_000,
    });
    if (outcome.code !== 0) {
      throw new Error(
        `Positive sink control failed (code=${String(outcome.code)}): ${outcome.stderr}`,
      );
    }
    return runtime.getSinkHits();
  } finally {
    resetFixture();
  }
}
