import {
  killLiveCgroup,
  setLiveCgroupFreeze,
  verifyLiveCgroup,
} from "./dockerCgroupOps.ts";
import { inspectLiveContainer } from "./dockerIsolation.ts";
import { startGatedWorkerLifecycle } from "./dockerLifecycle.ts";
import type { SupervisorDockerDriver } from "./dockerTypes.ts";

export {
  WORKER_EXIT_SIGNALS,
  isWorkerExitSignal,
} from "../shared/primitives.ts";
export type { WorkerExitSignal } from "../shared/primitives.ts";

export {
  SUPERVISOR_UID_GID,
  WORKER_CGROUP_NAME,
  WORKER_UID_GID,
} from "./dockerTypes.ts";
export type {
  BuildWorkerExecArgvOptions,
  ContainerInspection,
  ContainerIsolationProfile,
  ContainerMount,
  GatedWorkerLifecycleConfig,
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
  KillCgroupResult,
  ResolveDockerComposePluginPathOptions,
  ResolveDockerHostOptions,
  ResolveDockerMountTempRootOptions,
  ResolveUvPythonInstallDirOptions,
  SupervisorDockerDriver,
  WorkerExecHandle,
  WorkerExecOptions,
} from "./dockerTypes.ts";

export {
  buildAttachErrorFifoCleanupArgv,
  buildAttachErrorWorkerKillArgv,
  buildCgroupFallbackWorkerKillArgv,
  buildDockerControlArgv,
  buildGateFifoCreateArgs,
  buildWorkerAppProvisionArgs,
  buildWorkerAppWritePreflightArgv,
  buildWorkerExecArgv,
  parseWorkerPidFromStderr,
  verifyWorkerAppWritable,
} from "./dockerExec.ts";

export {
  assertContainerIsolation,
  loadRuntimeCompose,
} from "./dockerIsolation.ts";
export type { RuntimeComposeSpec } from "./dockerIsolation.ts";

export {
  buildDefaultHostToolPath,
  linkDockerComposePlugin,
  parseDockerComposePluginPathJson,
  getDockerComposePluginPathFromEnv,
  getDockerHostFromEnv,
  getUvPythonInstallDirFromEnv,
} from "./dockerEnv/dockerEnv.ts";

export {
  createDockerMountTempDir,
  getCanonicalDockerMountTempRootFromEnv,
  getDockerMountTempRootFromEnv,
} from "./dockerEnv/dockerMountTempRootHelpers.ts";

export { startGatedWorkerLifecycle } from "./dockerLifecycle.ts";

/**
 * Creates the production Docker + cgroup v2 `SupervisorDockerDriver` that
 * supervises the root-owned worker cgroup separately from PID 1 and forwarder.
 *
 * @returns Production `SupervisorDockerDriver`.
 */
export function createDockerDriver(): SupervisorDockerDriver {
  return {
    inspectContainer: inspectLiveContainer,
    verifyWorkerCgroup: verifyLiveCgroup,
    execInWorkerCgroup: (options) => {
      return startGatedWorkerLifecycle(options);
    },
    freezeWorkerCgroup: (containerId, cgroupName) => {
      return setLiveCgroupFreeze(containerId, cgroupName, "1");
    },
    killWorkerCgroup: killLiveCgroup,
    unfreezeWorkerCgroup: (containerId, cgroupName) => {
      return setLiveCgroupFreeze(containerId, cgroupName, "0");
    },
  };
}
