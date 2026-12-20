import type { ChildProcess } from "node:child_process";
import { getErrorCode } from "../fsNoFollow.ts";

const DEFAULT_GROUP_POLL_MS = 25 as const;
const DEFAULT_GROUP_GRACE_MS = 250 as const;
const DEFAULT_KILL_CONFIRM_MS = 1_000 as const;
const DEFAULT_GROUP_TIMEOUT_MS = 2_000 as const;

/** Minimal child-process contract needed to signal or reap a process group. */
export type ProcessGroupChild = Pick<ChildProcess, "pid" | "kill">;

/** Options controlling POSIX process-group exit confirmation. */
export type EnsureProcessGroupExitedOptions = {
  child: ProcessGroupChild;
  graceMs?: number;
  killConfirmMs?: number;
  timeoutMs?: number;
  forceImmediateKill?: boolean;
};

/**
 * Reports whether any process in POSIX process group `pgid` is still running.
 * Use during teardown or probes to verify no detached descendants remain live,
 * for example before releasing a campaign lock or deleting a scratch dir.
 *
 * @param pgid Positive process group ID (typically `child.pid` when detached).
 * @returns `true` while any member of the group exists; `false` otherwise.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    // Signal 0 probes group existence; ESRCH means every member has exited.
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    return getErrorCode(error) !== "ESRCH";
  }
}

/**
 * Delivers `signalName` to a detached child's entire POSIX process group so
 * descendant helpers terminate alongside the leader, such as during timeout or
 * cancellation teardown of an eval subprocess.
 *
 * @param options Child handle and POSIX signal name to deliver.
 */
export function signalProcessGroup(
  options: Readonly<{
    child: Readonly<ProcessGroupChild>;
    signalName: NodeJS.Signals;
  }>,
): void {
  const { child, signalName } = options;
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      // Negative PID targets the entire detached group; ignore already-exited.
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
 * Reaps a detached child's POSIX process group and confirms every descendant
 * has exited before returning. Use during subprocess teardown (for example
 * after a runner exits or aborts) so no orphan workers outlive a slot.
 *
 * @param options Child handle and optional grace, kill-confirm, or total caps.
 * @returns `true` once the process group has exited (or on Windows).
 */
export async function ensureProcessGroupExited(
  options: Readonly<EnsureProcessGroupExitedOptions>,
): Promise<boolean> {
  const { child } = options;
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
    signalProcessGroup({ child, signalName: "SIGKILL" });
    return _pollProcessGroupGone(pgid, Date.now() + immediateTimeoutMs);
  }
  // Escalate SIGTERM -> SIGKILL while preserving a post-KILL confirm window.
  const { graceMs, killConfirmMs } = _computeEscalationBudgets(options);
  signalProcessGroup({ child, signalName: "SIGTERM" });
  if (
    graceMs > 0 &&
    (await _pollProcessGroupGone(pgid, Date.now() + graceMs))
  ) {
    return true;
  }
  if (!isProcessGroupAlive(pgid)) {
    return true;
  }
  signalProcessGroup({ child, signalName: "SIGKILL" });
  return _pollProcessGroupGone(pgid, Date.now() + killConfirmMs);
}
