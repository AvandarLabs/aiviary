import type { WorkerExitSignal } from "../shared/primitives.ts";

/** Default delegated cgroup v2 leaf reserved for worker processes. */
export const WORKER_CGROUP_NAME = "magpie-worker" as const;

/** Unprivileged UID:GID assigned exclusively to task worker executions. */
export const WORKER_UID_GID = "10001:10001" as const;

/** Supervisor and forwarder UID:GID distinct from worker UID 10001. */
export const SUPERVISOR_UID_GID = "10002:10002" as const;

const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CGROUP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Validated mount entry reported by `docker inspect`. */
export type ContainerMount = {
  source: string;
  destination: string;
  readOnly: boolean;
};

/** Subset of `docker inspect` fields verified before slot dispatch. */
export type ContainerInspection = {
  id: string;
  imageDigest: string;
  networkMode: string;
  user: string;
  privileged: boolean;
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  mounts: ContainerMount[];
};

/** Parameters passed to `SupervisorDockerDriver.execInWorkerCgroup`. */
export type WorkerExecOptions = {
  containerId: string;
  cgroupName: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  input: Uint8Array;
  relayUrl?: URL;
  relaySocketPath?: string;
  onStdoutLine: (line: string) => void;
};

/** Parameters for building `docker exec` argv for a gated worker. */
export type BuildWorkerExecArgvOptions = {
  containerId: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
  gateFifoPath: string;
  argv: readonly string[];
};

/** Handle returned by `execInWorkerCgroup` exposing unified launch control. */
export type WorkerExecHandle = {
  exitPromise: Promise<{
    exitCode: number | null;
    signal: WorkerExitSignal | null;
  }>;
  cancelLaunch?: () => Promise<boolean | void>;
  waitLaunchSettled?: () => Promise<boolean | void>;
};

/** Optional bounded timing configuration for `startGatedWorkerLifecycle`. */
export type GatedWorkerLifecycleConfig = {
  gateOpenTimeoutMs?: number;
  gateJoinTimeoutMs?: number;
};

/** Spawned child process interface used by `startGatedWorkerLifecycle`. */
export type GatedWorkerSpawnHandle = {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  stdin: NodeJS.WritableStream;
  kill: (signal: NodeJS.Signals) => void;
  onceError: (callback: (error: Error) => void) => void;
  onceClose: (
    callback: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) => void;
};

/**
 * Injectable low-level operations for the unified gated worker launch
 * lifecycle. Cleanup ops (`killGatedWorkerPid`, `unlinkGateFifo`) must map
 * target-specific absence to resolution and reject on transport/helper errors.
 */
export type GatedWorkerLifecycleOps = {
  createGateFifo: (containerId: string, gateFifoPath: string) => Promise<void>;
  spawnGatedChild: (
    options: Readonly<BuildWorkerExecArgvOptions>,
  ) => GatedWorkerSpawnHandle;
  attachWorkerPid: (
    options: Readonly<{
      containerId: string;
      cgroupName: string;
      pid: string;
    }>,
  ) => Promise<void>;
  openGateFifo: (
    options: Readonly<{
      containerId: string;
      gateFifoPath: string;
      signal: AbortSignal;
      timeoutMs: number;
    }>,
  ) => Promise<void>;
  killGatedWorkerPid: (
    containerId: string,
    pid: string,
    execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
  ) => Promise<void>;
  unlinkGateFifo: (
    containerId: string,
    gateFifoPath: string,
    execOptions?: Readonly<{ timeoutMs?: number; signal?: AbortSignal }>,
  ) => Promise<void>;
};

/** Result of attempting to kill and verify empty a worker cgroup. */
export type KillCgroupResult = {
  confirmed: boolean;
};

/** Injectable container and cgroup supervision interface. */
export type SupervisorDockerDriver = {
  inspectContainer: (containerId: string) => Promise<ContainerInspection>;
  verifyWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
  execInWorkerCgroup: (
    options: Readonly<WorkerExecOptions>,
  ) => WorkerExecHandle;
  freezeWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
  killWorkerCgroup: (
    containerId: string,
    cgroupName: string,
    timeoutMs: number,
  ) => Promise<KillCgroupResult>;
  unfreezeWorkerCgroup: (
    containerId: string,
    cgroupName: string,
  ) => Promise<void>;
};

/** Isolation profile enforced by `assertContainerIsolation`. */
export type ContainerIsolationProfile = "inner" | "harbor-main";

/** Options for resolving the active host `DOCKER_HOST` endpoint. */
export type ResolveDockerHostOptions = {
  explicit?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inspectContextHost?: () => Promise<string | undefined>;
};

/** Options for resolving the host `docker-compose` CLI plugin binary path. */
export type ResolveDockerComposePluginPathOptions = {
  explicit?: string;
  inspectPluginsJson?: () => Promise<string | undefined>;
};

/** Options for resolving the host uv-managed Python directory. */
export type ResolveUvPythonInstallDirOptions = {
  explicit?: string;
  env?: Readonly<Record<string, string | undefined>>;
  inspectUvPythonDir?: () => Promise<string | undefined>;
};

/** Options for resolving the Docker-mountable temporary parent directory. */
export type ResolveDockerMountTempRootOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  osTmpDir?: string;
};

/** Validates a Docker container identifier before passing it to `execFile`. */
export function assertValidContainerId(containerId: string): void {
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw new Error(`Invalid Docker container ID: ${containerId}`);
  }
}

/** Validates a cgroup v2 leaf name against path traversal or injection. */
export function assertValidCgroupName(cgroupName: string): void {
  if (!CGROUP_NAME_RE.test(cgroupName)) {
    throw new Error(`Invalid worker cgroup name: ${cgroupName}`);
  }
}
