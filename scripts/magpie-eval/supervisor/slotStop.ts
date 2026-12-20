import { createDockerDriver, WORKER_CGROUP_NAME } from "./docker.ts";
import type { SupervisorDockerDriver, WorkerExecHandle } from "./docker.ts";
import { DEFAULT_STOP_CONFIRM_TIMEOUT_MS } from "./supervisorTypes.ts";
import type { StopSlotOptions } from "./supervisorTypes.ts";

/** Tracks containers confirmed stopped to keep `stopSlot` idempotent. */
const CONFIRMED_STOPPED_CONTAINERS = new Set<string>();

/** Tracks in-flight worker launches per container so stop joins placement. */
const ACTIVE_CONTAINER_LAUNCHES = new Map<string, Set<WorkerExecHandle>>();

/** Clears a container's confirmed-stopped mark before starting a new worker. */
export function markContainerRunning(containerId: string): void {
  CONFIRMED_STOPPED_CONTAINERS.delete(containerId);
}

/** Registers an active worker launch handle for `containerId`. */
export function registerContainerLaunch(
  containerId: string,
  handle: WorkerExecHandle,
): () => void {
  const existing = ACTIVE_CONTAINER_LAUNCHES.get(containerId) ?? new Set();
  existing.add(handle);
  ACTIVE_CONTAINER_LAUNCHES.set(containerId, existing);
  return () => {
    const active = ACTIVE_CONTAINER_LAUNCHES.get(containerId);
    if (active === undefined) {
      return;
    }
    active.delete(handle);
    if (active.size === 0) {
      ACTIVE_CONTAINER_LAUNCHES.delete(containerId);
    }
  };
}

/** Cancels and joins pending worker launch continuations for `containerId`. */
async function _cancelActiveContainerLaunches(
  containerId: string,
): Promise<boolean> {
  const active = ACTIVE_CONTAINER_LAUNCHES.get(containerId);
  if (active === undefined || active.size === 0) {
    return true;
  }
  const settled = await Promise.all(
    [...active].map(async (handle) => {
      try {
        const cancelResult = await handle.cancelLaunch?.();
        const waitResult = await handle.waitLaunchSettled?.();
        return cancelResult !== false && waitResult !== false;
      } catch {
        return false;
      }
    }),
  );
  return settled.every(Boolean);
}

/** Freezes, kills, confirms empty, and unfreezes the worker cgroup. */
export async function stopWorkerCgroup(options: {
  driver: Readonly<SupervisorDockerDriver>;
  containerId: string;
  cgroupName: string;
  timeoutMs: number;
  launchJoined?: boolean;
}): Promise<boolean> {
  const { driver, containerId, cgroupName, timeoutMs } = options;
  const activeJoined = await _cancelActiveContainerLaunches(containerId);
  const allLaunchesJoined = activeJoined && options.launchJoined !== false;
  await driver.freezeWorkerCgroup(containerId, cgroupName);
  const { confirmed } = await driver.killWorkerCgroup(
    containerId,
    cgroupName,
    timeoutMs,
  );
  if (!confirmed || !allLaunchesJoined) {
    return false;
  }
  await driver.unfreezeWorkerCgroup(containerId, cgroupName);
  CONFIRMED_STOPPED_CONTAINERS.add(containerId);
  return true;
}

/**
 * Idempotently cancels any pending worker launch continuations, freezes and
 * kills all worker-cgroup members (including detached descendants), confirms
 * the worker cgroup is empty, and unfreezes for grading.
 * Keeps PID 1 and the loopback forwarder intact. Throws if stop cannot be
 * confirmed so grading never reads a live workspace.
 *
 * @param containerId Target task container ID.
 * @param options Optional driver, cgroup name, and confirmation timeout.
 */
export async function stopSlot(
  containerId: string,
  options: Readonly<StopSlotOptions> = {},
): Promise<void> {
  const hasActiveLaunch =
    (ACTIVE_CONTAINER_LAUNCHES.get(containerId)?.size ?? 0) > 0;
  if (CONFIRMED_STOPPED_CONTAINERS.has(containerId) && !hasActiveLaunch) {
    return;
  }
  const driver = options.driver ?? createDockerDriver();
  const cgroupName = options.cgroupName ?? WORKER_CGROUP_NAME;
  const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_CONFIRM_TIMEOUT_MS;
  const confirmed = await stopWorkerCgroup({
    driver,
    containerId,
    cgroupName,
    timeoutMs,
  });
  if (!confirmed) {
    throw new Error(
      `Lost stop confirmation for worker cgroup in container ${containerId}.`,
    );
  }
}
