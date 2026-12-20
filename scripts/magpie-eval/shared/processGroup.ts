import type { ChildProcess } from "node:child_process";
import { getErrorCode } from "./fsNoFollow.ts";

const DEFAULT_GROUP_POLL_MS = 25 as const;
const DEFAULT_GROUP_GRACE_MS = 250 as const;
const DEFAULT_KILL_CONFIRM_MS = 1_000 as const;
const DEFAULT_GROUP_TIMEOUT_MS = 2_000 as const;

/** Options controlling POSIX process-group exit confirmation. */
export type EnsureProcessGroupExitedOptions = {
  graceMs?: number;
  killConfirmMs?: number;
  timeoutMs?: number;
  forceImmediateKill?: boolean;
};

/**
 * Returns true iff any process in POSIX process group `pgid` still exists.
 *
 * @param pgid Positive process group ID (typically `child.pid` when detached).
 * @returns `true` unless `process.kill(-pgid, 0)` reports `ESRCH`.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    return getErrorCode(error) !== "ESRCH";
  }
}

/**
 * Signals the spawned child's POSIX process group (`-child.pid`) when running
 * detached on POSIX, falling back to `child.kill(signalName)` otherwise.
 *
 * @param child Spawned `ChildProcess` handle.
 * @param signalName POSIX signal to deliver.
 */
export function signalProcessGroup(
  child: Readonly<ChildProcess>,
  signalName: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signalName);
      return;
    } catch (error: unknown) {
      if (getErrorCode(error) === "ESRCH") {
        return;
      }
    }
  }
  child.kill(signalName);
}

/** Polls until POSIX process group `pgid` reports `ESRCH` or deadline hits. */
async function _pollProcessGroupGone(
  pgid: number,
  deadlineMs: number,
): Promise<boolean> {
  if (!isProcessGroupAlive(pgid)) {
    return true;
  }
  if (Date.now() >= deadlineMs) {
    return false;
  }
  await new Promise<void>((resolveWait) => {
    setTimeout(resolveWait, DEFAULT_GROUP_POLL_MS);
  });
  return _pollProcessGroupGone(pgid, deadlineMs);
}

/** Splits escalation budgets so `SIGTERM` never starves post-`KILL` polling. */
function _computeEscalationBudgets(
  options: Readonly<EnsureProcessGroupExitedOptions>,
): { graceMs: number; killConfirmMs: number } {
  if (options.timeoutMs === undefined) {
    return {
      graceMs: Math.max(0, options.graceMs ?? DEFAULT_GROUP_GRACE_MS),
      killConfirmMs: Math.max(
        0,
        options.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS,
      ),
    };
  }
  const totalMs = Math.max(0, options.timeoutMs);
  const requestedKillMs =
    options.killConfirmMs ??
    Math.min(DEFAULT_KILL_CONFIRM_MS, Math.ceil(totalMs / 2));
  const killConfirmMs = Math.min(totalMs, Math.max(0, requestedKillMs));
  const maxGraceMs = Math.max(0, totalMs - killConfirmMs);
  const graceMs = Math.min(
    Math.max(0, options.graceMs ?? DEFAULT_GROUP_GRACE_MS),
    maxGraceMs,
  );
  return { graceMs, killConfirmMs };
}

/**
 * Ensures all descendants in a detached child's POSIX process group have
 * exited before returning, escalating from `SIGTERM` to `SIGKILL` (or sending
 * immediate `SIGKILL` when `forceImmediateKill` is set) while reserving a
 * dedicated post-`SIGKILL` confirmation window.
 *
 * @param child Detached `ChildProcess` handle whose group should be reaped.
 * @param options Optional grace period, post-KILL window, total cap, or immediate kill.
 * @returns `true` once the process group reports `ESRCH` (or on Windows).
 */
export async function ensureProcessGroupExited(
  child: Readonly<ChildProcess>,
  options: Readonly<EnsureProcessGroupExitedOptions> = {},
): Promise<boolean> {
  if (process.platform === "win32" || child.pid === undefined) {
    return true;
  }
  const pgid = child.pid;
  if (!isProcessGroupAlive(pgid)) {
    return true;
  }
  if (options.forceImmediateKill === true) {
    const immediateTimeoutMs = Math.max(
      0,
      options.timeoutMs ?? options.killConfirmMs ?? DEFAULT_GROUP_TIMEOUT_MS,
    );
    signalProcessGroup(child, "SIGKILL");
    return _pollProcessGroupGone(pgid, Date.now() + immediateTimeoutMs);
  }
  const { graceMs, killConfirmMs } = _computeEscalationBudgets(options);
  signalProcessGroup(child, "SIGTERM");
  if (
    graceMs > 0 &&
    (await _pollProcessGroupGone(pgid, Date.now() + graceMs))
  ) {
    return true;
  }
  if (!isProcessGroupAlive(pgid)) {
    return true;
  }
  signalProcessGroup(child, "SIGKILL");
  return _pollProcessGroupGone(pgid, Date.now() + killConfirmMs);
}
