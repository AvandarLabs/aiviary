import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isWorkerExitSignal } from "../shared/primitives.ts";
import type { WorkerExitSignal } from "../shared/primitives.ts";
import {
  attachWorkerPidToCgroup,
  openWorkerGateFifo,
} from "./dockerCgroupOps.ts";
import {
  abortGateOpen,
  cleanupCancelledOrFailedLaunch,
  createGatedLifecycleControls,
} from "./dockerCleanup.ts";
import type { GatedLifecycleState } from "./dockerCleanup.ts";
import {
  buildAttachErrorFifoCleanupArgv,
  buildAttachErrorWorkerKillArgv,
  buildGateFifoCreateArgs,
  buildWorkerExecArgv,
  execDockerControl,
  execDockerSafe,
  parseWorkerPidFromStderr,
} from "./dockerExec.ts";
import {
  assertValidCgroupName,
  assertValidContainerId,
} from "./dockerTypes.ts";
import type {
  BuildWorkerExecArgvOptions,
  GatedWorkerLifecycleConfig,
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
  WorkerExecHandle,
  WorkerExecOptions,
} from "./dockerTypes.ts";

const GATE_FIFO_DIR = "/tmp/magpie-gates" as const;
const DEFAULT_GATE_OPEN_TIMEOUT_MS = 5_000;
const DEFAULT_GATE_JOIN_TIMEOUT_MS = 6_000;

/** Attaches UTF-8 line-splitting stdout reader to a spawned worker process. */
function _attachStdoutLineReader(
  stdout: NodeJS.ReadableStream,
  onStdoutLine: (line: string) => void,
): () => void {
  let stdoutBuffer = "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += decoder.decode(chunk, { stream: true });
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    lines.forEach((line) => {
      onStdoutLine(line);
    });
  });
  return () => {
    const tail = stdoutBuffer + decoder.decode();
    if (tail.length > 0) {
      onStdoutLine(tail);
    }
  };
}

/** Shared context for gated child spawn, stderr watch, and cgroup attach. */
type GatedSpawnContext = {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  execOptions: Readonly<WorkerExecOptions>;
  gateFifoPath: string;
  gateOpenTimeoutMs: number;
  gateJoinTimeoutMs: number;
};

/** Returns true iff launch cancellation or gate abort has already fired. */
function _isGatedLaunchStopped(state: Readonly<GatedLifecycleState>): boolean {
  return state.cancelled || state.gateAbortController.signal.aborted;
}

/** Places a gated PID into its cgroup and opens the gate if uncancelled. */
async function _runWorkerPlacement(
  options: Readonly<GatedSpawnContext & { pid: string }>,
): Promise<void> {
  const { state, ops, execOptions, gateFifoPath, pid } = options;
  const cleanup = () => {
    return cleanupCancelledOrFailedLaunch({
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
    await cleanup();
    return;
  }
  try {
    await ops.attachWorkerPid({
      containerId: execOptions.containerId,
      cgroupName: execOptions.cgroupName,
      pid,
    });
    if (_isGatedLaunchStopped(state)) {
      await cleanup();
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
    await cleanup();
  }
}

/** Watches gated stderr for worker PID and starts unified placement. */
function _watchGatedWorkerStderr(
  options: Readonly<GatedSpawnContext & { stderr: NodeJS.ReadableStream }>,
): void {
  let pidSeen = false;
  let stderrBuffer = "";
  options.stderr.on("data", (chunk: Buffer) => {
    if (pidSeen) {
      return;
    }
    stderrBuffer += chunk.toString("utf8");
    const pid = parseWorkerPidFromStderr(stderrBuffer);
    if (pid === undefined) {
      return;
    }
    pidSeen = true;
    options.state.placementPromise = _runWorkerPlacement({
      ...options,
      pid,
    });
  });
}

/** Spawns the gated child, wires stdio, and awaits child close. */
function _spawnAndTrackGatedChild(
  options: Readonly<GatedSpawnContext>,
): Promise<{ exitCode: number | null; signal: WorkerExitSignal | null }> {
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
  _watchGatedWorkerStderr({ ...options, stderr: child.stderr });
  child.stdin.on("error", () => {});
  child.stdin.end(Buffer.from(execOptions.input));
  return new Promise((resolvePromise, rejectPromise) => {
    child.onceError((error) => {
      abortGateOpen(state, "Gated worker child errored before gate opened.");
      rejectPromise(error);
    });
    child.onceClose((code, signal) => {
      abortGateOpen(state, "Gated worker reader exited.");
      flushStdout();
      resolvePromise({
        exitCode: code,
        signal: isWorkerExitSignal(signal) ? signal : null,
      });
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
    onceError: (callback) => {
      child.once("error", callback);
    },
    onceClose: (callback) => {
      child.once("close", callback);
    },
  };
}

/** Default production Docker/Colima ops for `startGatedWorkerLifecycle`. */
function _createDefaultGatedWorkerOps(): GatedWorkerLifecycleOps {
  return {
    createGateFifo: async (containerId, gateFifoPath) => {
      await execDockerControl(
        containerId,
        buildGateFifoCreateArgs(gateFifoPath),
      );
    },
    spawnGatedChild: _spawnLiveGatedDockerChild,
    attachWorkerPid: attachWorkerPidToCgroup,
    openGateFifo: openWorkerGateFifo,
    killGatedWorkerPid: async (containerId, pid, execOptions) => {
      await execDockerSafe(
        buildAttachErrorWorkerKillArgv(containerId, pid),
        "docker:gate-kill",
        "Verify Docker container availability and retry.",
        execOptions,
      );
    },
    unlinkGateFifo: async (containerId, gateFifoPath, execOptions) => {
      await execDockerSafe(
        buildAttachErrorFifoCleanupArgv(containerId, gateFifoPath),
        "docker:gate-cleanup",
        "Verify Docker container availability and retry.",
        execOptions,
      );
    },
  };
}

/** Continues FIFO creation into cancelled cleanup or gated child spawn. */
function _continueAfterGateFifoCreated(options: {
  fifoPromise: Promise<void>;
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  execOptions: Readonly<WorkerExecOptions>;
  gateFifoPath: string;
  gateOpenTimeoutMs: number;
  gateJoinTimeoutMs: number;
}): Promise<{ exitCode: number | null; signal: WorkerExitSignal | null }> {
  return options.fifoPromise.then(async () => {
    if (options.state.cancelled) {
      await cleanupCancelledOrFailedLaunch({
        state: options.state,
        ops: options.ops,
        containerId: options.execOptions.containerId,
        gateFifoPath: options.gateFifoPath,
        deadlineMs:
          options.state.cancelDeadlineMs ??
          Date.now() + options.gateJoinTimeoutMs,
      });
      return { exitCode: null, signal: "SIGKILL" as const };
    }
    return _spawnAndTrackGatedChild({
      state: options.state,
      ops: options.ops,
      execOptions: options.execOptions,
      gateFifoPath: options.gateFifoPath,
      gateOpenTimeoutMs: options.gateOpenTimeoutMs,
      gateJoinTimeoutMs: options.gateJoinTimeoutMs,
    });
  });
}

/**
 * Unifies FIFO setup, gated worker spawn, cgroup attachment, bounded and
 * cancellable gate open, and cancellation into one lifecycle. Prevents a
 * cancelled launch from spawning or opening its gate, aborts FIFO open if the
 * reader disappears, and surfaces `false` from `cancelLaunch` or
 * `waitLaunchSettled` if pending operations exceed the bounded deadline.
 *
 * @param options Worker exec contract.
 * @param ops Optional injectable lifecycle operations (defaults to Docker).
 * @param config Optional bounded gate-open and join timeouts.
 * @returns `WorkerExecHandle` with exit and launch cancellation controls.
 */
export function startGatedWorkerLifecycle(
  options: Readonly<WorkerExecOptions>,
  ops: Readonly<GatedWorkerLifecycleOps> = _createDefaultGatedWorkerOps(),
  config: Readonly<GatedWorkerLifecycleConfig> = {},
): WorkerExecHandle {
  assertValidContainerId(options.containerId);
  assertValidCgroupName(options.cgroupName);
  const gateOpenTimeoutMs =
    config.gateOpenTimeoutMs ?? DEFAULT_GATE_OPEN_TIMEOUT_MS;
  const gateJoinTimeoutMs =
    config.gateJoinTimeoutMs ??
    config.gateOpenTimeoutMs ??
    DEFAULT_GATE_JOIN_TIMEOUT_MS;
  const gateFifoPath = `${GATE_FIFO_DIR}/gate-${randomBytes(8).toString("hex")}`;
  const state: GatedLifecycleState = {
    cancelled: false,
    launchUnconfirmed: false,
    cleanupConfirmed: false,
    gateAbortController: new AbortController(),
  };
  const fifoPromise = ops.createGateFifo(options.containerId, gateFifoPath);
  const exitPromise = _continueAfterGateFifoCreated({
    fifoPromise,
    state,
    ops,
    execOptions: options,
    gateFifoPath,
    gateOpenTimeoutMs,
    gateJoinTimeoutMs,
  });
  return {
    exitPromise,
    ...createGatedLifecycleControls({
      state,
      ops,
      containerId: options.containerId,
      gateFifoPath,
      fifoPromise,
      gateJoinTimeoutMs,
    }),
  };
}
