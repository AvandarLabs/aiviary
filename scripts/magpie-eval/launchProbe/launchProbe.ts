import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startFakeOllama } from "./fakeOllama.ts";
import { snapshotAllProtectedRoots } from "./hostileFixture.ts";
import { runIsolationMatrixWithLauncher } from "./probeCases.ts";
import { encodePiSessionCwd } from "./probeTypes.ts";
import type {
  CapturedRequest,
  FilterContext,
  Probe,
  ProbeLaunchOptions,
  RunChildOptions,
  RunChildResult,
  TreeInventory,
} from "./probeTypes.ts";
import { PTY_DRIVER, runObservedChild } from "./rpcSession/rpcSession.ts";
import {
  expandManyPaths,
  extractWireSummary,
  isProtectedViolation,
  readTelemetryLog,
} from "./wireSummary.ts";

export { createHostileFixture, snapshotTree } from "./hostileFixture.ts";
export { encodePiSessionCwd } from "./probeTypes.ts";
export type {
  CapturedRequest,
  ConnectionEvent,
  FsEvent,
  HostileFixture,
  Probe,
  ProbeLaunchOptions,
  SpawnEvent,
  TreeEntry,
  TreeInventory,
} from "./probeTypes.ts";

const OBSERVE_HREF = pathToFileURL(
  join(dirname(new URL(import.meta.url).pathname), "observe.mjs"),
).href;

type BuildProbeReportOptions = {
  options: Readonly<ProbeLaunchOptions>;
  logPath: string;
  sessionDir: string | undefined;
  requests: CapturedRequest[];
  before: Record<string, TreeInventory>;
  after: Record<string, TreeInventory>;
  runResult: RunChildResult;
};

/** Builds the URL-encoded `--import` URL for `observe.mjs`. */
function _buildObserveHref(options: {
  logPath: string;
  readyPath: string;
  fakePort: number | undefined;
  watchPrefixes: readonly string[];
}): string {
  const observeUrl = new URL(OBSERVE_HREF);
  const payload = {
    logPath: options.logPath,
    readyPath: options.readyPath,
    role: "wrapper",
    fakePort: options.fakePort,
    observeHref: OBSERVE_HREF,
    watchPrefixes: options.watchPrefixes,
  };
  observeUrl.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"),
  );
  return observeUrl.href;
}

/** Builds the path-prefix filter context for violation detection. */
async function _buildFilterContext(
  options: Readonly<ProbeLaunchOptions>,
  sessionDir: string | undefined,
): Promise<FilterContext> {
  return {
    protectedPrefixes: await expandManyPaths(options.protectedRoots ?? []),
    allowedPrefixes: await expandManyPaths(options.allowedPaths ?? []),
    birdHomePrefixes: await expandManyPaths(
      options.birdHome !== undefined ? [options.birdHome] : [],
    ),
    homePrefixes: await expandManyPaths(
      options.home !== undefined ? [options.home] : [],
    ),
    sessionDirPrefixes: await expandManyPaths(
      sessionDir !== undefined ? [sessionDir] : [],
    ),
    cwdPrefixes: await expandManyPaths([options.cwd]),
    allowCwdGitStat: options.pty === true,
  };
}

/** Parses probe telemetry and assembles the final `Probe` report. */
async function _buildProbeReport(
  params: Readonly<BuildProbeReportOptions>,
): Promise<Probe> {
  const { options, logPath, sessionDir, requests, before, after, runResult } =
    params;
  const log = await readTelemetryLog(logPath);
  const context = await _buildFilterContext(options, sessionDir);
  const protectedOperations = [...log.reads, ...log.writes].filter((event) => {
    return isProtectedViolation(event, context);
  });
  const piSpawn = log.spawns.find((event) => {
    return (
      event.role === "wrapper" &&
      event.args[0]?.endsWith(join("dist", "bundle", "cli.js"))
    );
  });
  const wire = extractWireSummary(requests);
  return {
    ...runResult,
    ...log,
    blockedConnections: log.connections.filter((connection) => {
      return connection.blocked;
    }),
    protectedOperations,
    childArgv: piSpawn ? [piSpawn.command, ...piSpawn.args] : [],
    childEnv: piSpawn?.env ?? {},
    ...wire,
    requests,
    before,
    after,
  };
}

/** Resolves the bird's sessions root and active cwd session directory. */
async function _buildSessionPaths(
  options: Readonly<ProbeLaunchOptions>,
): Promise<{
  sessionsRoot: string | undefined;
  sessionDir: string | undefined;
}> {
  const realCwd = await realpath(options.cwd).catch(() => {
    return resolve(options.cwd);
  });
  const sessionsRoot =
    options.birdHome !== undefined
      ? join(options.birdHome, "agent", "sessions")
      : undefined;
  const sessionDir =
    sessionsRoot !== undefined
      ? join(sessionsRoot, encodePiSessionCwd(realCwd))
      : undefined;
  return { sessionsRoot, sessionDir };
}

type BuildChildInvocationOptions = {
  options: Readonly<ProbeLaunchOptions>;
  observeHref: string;
  logPath: string;
  readyPath: string;
  ptySignalAckPath: string | undefined;
};

/** Builds child command, args, and options for `runObservedChild`. */
function _buildChildInvocation(
  params: Readonly<BuildChildInvocationOptions>,
): RunChildOptions {
  const { options, observeHref, logPath, readyPath, ptySignalAckPath } = params;
  const nodeArgs = ["--import", observeHref, options.entry, ...options.args];
  return {
    command: options.pty === true ? "python3" : process.execPath,
    args:
      options.pty === true
        ? [
            "-c",
            PTY_DRIVER,
            ptySignalAckPath ?? "",
            process.execPath,
            ...nodeArgs,
          ]
        : nodeArgs,
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    rpcCommands: options.rpcCommands,
    closeStdinImmediately: options.closeStdinImmediately,
    signal: options.signal,
    signalAfterMs: options.signalAfterMs,
    signalWhenChildReady: options.signalWhenChildReady,
    signalReadyChildSuffix: options.signalReadyChildSuffix,
    logPath,
    readyPath,
    ptySignalAckPath,
    timeoutMs: options.timeoutMs ?? 25000,
  };
}

type ExecuteProbeRunResult = {
  sessionDir: string | undefined;
  before: Record<string, TreeInventory>;
  after: Record<string, TreeInventory>;
  runResult: RunChildResult;
};

/** Resolves session paths and spawns the observed child process. */
async function _executeProbeRun(
  options: Readonly<ProbeLaunchOptions>,
  paths: Readonly<{
    logPath: string;
    readyPath: string;
    ptySignalAckPath: string | undefined;
  }>,
  fakePort: number | undefined,
): Promise<ExecuteProbeRunResult> {
  const protectedRoots = options.protectedRoots ?? [];
  const { sessionsRoot, sessionDir } = await _buildSessionPaths(options);
  const before = await snapshotAllProtectedRoots(
    protectedRoots,
    sessionDir,
    sessionsRoot,
  );
  const watchPrefixes = await expandManyPaths([
    ...protectedRoots,
    ...(options.birdHome !== undefined ? [options.birdHome] : []),
    ...(options.home !== undefined ? [options.home] : []),
    options.cwd,
    homedir(),
  ]);
  const observeHref = _buildObserveHref({
    logPath: paths.logPath,
    readyPath: paths.readyPath,
    fakePort,
    watchPrefixes,
  });
  const runResult = await runObservedChild(
    _buildChildInvocation({ options, observeHref, ...paths }),
  );
  const after = await snapshotAllProtectedRoots(
    protectedRoots,
    sessionDir,
    sessionsRoot,
  );
  return { sessionDir, before, after, runResult };
}

/**
 * Runs a Node entry point under the test-only preload observer, collecting
 * filesystem, child-process, network, argv/env, wire-request, and before/after
 * tree inventories in memory without modifying production code.
 *
 * @param options Entry script, argv, cwd, optional env/RPC/PTY/signal/roots.
 * @returns Full in-memory probe report.
 */
export async function probeLaunch(
  options: Readonly<ProbeLaunchOptions>,
): Promise<Probe> {
  const probeTemp = await mkdtemp(join(tmpdir(), "probe-run-"));
  const logPath = join(probeTemp, "events.jsonl");
  const readyPath = join(probeTemp, "child-ready.jsonl");
  const ptySignalAckPath =
    options.pty === true ? join(probeTemp, "pty-signal.txt") : undefined;
  await Promise.all([
    writeFile(logPath, "", "utf8"),
    writeFile(readyPath, "", "utf8"),
  ]);
  const fakeOllama =
    options.fakeOllama !== false
      ? await startFakeOllama({
          modelAvailable: options.fakeModelAvailable ?? true,
          replyText: options.fakeChatReply ?? "OK",
        })
      : undefined;
  try {
    const execution = await _executeProbeRun(
      options,
      { logPath, readyPath, ptySignalAckPath },
      fakeOllama?.port,
    );
    return await _buildProbeReport({
      options,
      logPath,
      sessionDir: execution.sessionDir,
      requests: fakeOllama?.requests ?? [],
      before: execution.before,
      after: execution.after,
      runResult: execution.runResult,
    });
  } finally {
    await fakeOllama?.close();
    await rm(probeTemp, { recursive: true, force: true });
  }
}

/**
 * Runs the full real-CLI isolation matrix against an isolated bird entry point
 * (`magpie` or `magpie-legacy`) and cleans up its hostile fixture afterwards.
 *
 * @param options Entry script path, bird command name, and sentinel text.
 */
export async function runIsolationMatrix(
  options: Readonly<{ entry: string; birdName: string; sentinel: string }>,
): Promise<void> {
  await runIsolationMatrixWithLauncher(probeLaunch, options);
}
