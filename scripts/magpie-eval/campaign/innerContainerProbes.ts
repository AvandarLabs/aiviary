import { EVAL_NODE_PATH } from "../barePi/barePi.ts";
import {
  isSignalAborted,
  sleepAbortable,
  TASK_LOOPBACK_PROBE_SCRIPT,
} from "./innerContainerCommand.ts";
import type {
  InnerContainerExecRunner,
  WaitForSupervisorSocketOptions,
  WaitForTaskLoopbackOptions,
} from "./innerContainerTypes.ts";

const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const RELAY_SOCKET_POLL_MS = 100;
const RELAY_SOCKET_TIMEOUT_MS = 10_000;
const TASK_READY_TIMEOUT_MS = 10_000;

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

/** Handles one failed supervisor probe, throwing on abort, exit, or timeout. */
async function _handleSupervisorProbeError(
  options: Readonly<WaitForSupervisorSocketOptions>,
  error: unknown,
): Promise<void> {
  if (isSignalAborted(options.signal)) {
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
  if (isSignalAborted(options.signal)) {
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
  await sleepAbortable(RELAY_SOCKET_POLL_MS, options.signal);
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
  if (isSignalAborted(options.signal)) {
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
    if (isSignalAborted(options.signal)) {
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
  await sleepAbortable(RELAY_SOCKET_POLL_MS, options.signal);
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

/** Starts one Compose service detached and returns its container ID. */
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
export async function startInnerComposeServices(options: {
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
