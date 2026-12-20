import { spawn } from "node:child_process";
import { getErrorCode } from "../shared/fsNoFollow.ts";
import { DEFAULT_HARBOR_TIMEOUT_MS } from "./outerTypes.ts";
import type {
  OuterProcessInvocation,
  OuterProcessResult,
  SpawnHarborProcessOptions,
} from "./outerTypes.ts";

const HARBOR_ABORT_KILL_GRACE_MS = 2_000 as const;
const HARBOR_GROUP_EXIT_TIMEOUT_MS = 5_000 as const;
const HARBOR_GROUP_POLL_MS = 25 as const;

/** Returns true iff any process in POSIX process group `pgid` still exists. */
function _isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    return getErrorCode(error) !== "ESRCH";
  }
}

/** Signals the spawned process group on POSIX (falling back to child). */
function _signalHarborProcessGroup(
  child: ReturnType<typeof spawn>,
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

/** Polls until a POSIX process group reports `ESRCH` or deadline expires. */
async function _pollProcessGroupGone(
  pgid: number,
  checkAlive: (targetPgid: number) => boolean,
  deadlineMs: number,
): Promise<boolean> {
  if (!checkAlive(pgid)) {
    return true;
  }
  if (Date.now() >= deadlineMs) {
    return false;
  }
  await new Promise<void>((resolveWait) => {
    setTimeout(resolveWait, HARBOR_GROUP_POLL_MS);
  });
  return _pollProcessGroupGone(pgid, checkAlive, deadlineMs);
}

/** Ensures all descendants in the spawned process group exit first. */
async function _ensureHarborGroupExited(
  child: ReturnType<typeof spawn>,
  options: Readonly<{
    graceMs: number;
    timeoutMs: number;
    checkAlive: (targetPgid: number) => boolean;
  }>,
): Promise<boolean> {
  if (process.platform === "win32" || child.pid === undefined) {
    return true;
  }
  const pgid = child.pid;
  if (!options.checkAlive(pgid)) {
    return true;
  }
  const finalDeadline = Date.now() + options.timeoutMs;
  const graceDeadline = Math.min(finalDeadline, Date.now() + options.graceMs);
  _signalHarborProcessGroup(child, "SIGTERM");
  if (await _pollProcessGroupGone(pgid, options.checkAlive, graceDeadline)) {
    return true;
  }
  _signalHarborProcessGroup(child, "SIGKILL");
  return _pollProcessGroupGone(pgid, options.checkAlive, finalDeadline);
}

/** Wires timeout and `AbortSignal` termination timers onto a child. */
function _bindHarborChildTimers(
  child: ReturnType<typeof spawn>,
  signal: AbortSignal | undefined,
  abortKillGraceMs: number,
): () => void {
  let abortKillTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    _signalHarborProcessGroup(child, "SIGTERM");
    abortKillTimer = setTimeout(() => {
      _signalHarborProcessGroup(child, "SIGKILL");
    }, abortKillGraceMs);
    abortKillTimer.unref();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    _signalHarborProcessGroup(child, "SIGKILL");
  }, DEFAULT_HARBOR_TIMEOUT_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    if (abortKillTimer !== undefined) {
      clearTimeout(abortKillTimer);
    }
    signal?.removeEventListener("abort", onAbort);
  };
}

/** Attaches drain, error, and close handlers to a spawned Harbor child. */
function _awaitHarborChildExit(
  child: ReturnType<typeof spawn>,
  signal: AbortSignal | undefined,
  timing: Readonly<{
    graceMs: number;
    timeoutMs: number;
    checkAlive: (targetPgid: number) => boolean;
  }>,
): Promise<OuterProcessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanupTimers = _bindHarborChildTimers(child, signal, timing.graceMs);
    child.stdout?.resume();
    child.stderr?.resume();
    child.once("error", (error) => {
      cleanupTimers();
      if (child.pid !== undefined) {
        _signalHarborProcessGroup(child, "SIGKILL");
      }
      rejectPromise(error);
    });
    child.once("close", (code, exitSignal) => {
      cleanupTimers();
      void _ensureHarborGroupExited(child, timing).then((creatorsStopped) => {
        resolvePromise({
          exitCode: code,
          signal: exitSignal,
          stdout: "",
          stderr: "",
          creatorsStopped,
        });
      });
    });
  });
}

/**
 * Default native Harbor process runner spawning `uvx` in its own POSIX process
 * group without a shell. Drains stdout/stderr, propagates `invocation.signal`
 * to the full process group with `SIGTERM` -> `SIGKILL` escalation, and
 * verifies all creator descendants have exited before resolving.
 *
 * @param invocation Command, argv, cwd, env, and optional abort signal.
 * @param processOptions Optional grace/group-exit timing overrides for tests.
 * @returns Exit status and `creatorsStopped` confirmation flag.
 */
export function spawnHarborProcess(
  invocation: Readonly<OuterProcessInvocation>,
  processOptions: Readonly<SpawnHarborProcessOptions> = {},
): Promise<OuterProcessResult> {
  if (invocation.signal?.aborted === true) {
    return Promise.resolve({
      exitCode: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      creatorsStopped: true,
    });
  }
  const timing = {
    graceMs: processOptions.abortKillGraceMs ?? HARBOR_ABORT_KILL_GRACE_MS,
    timeoutMs:
      processOptions.groupExitTimeoutMs ?? HARBOR_GROUP_EXIT_TIMEOUT_MS,
    checkAlive: processOptions.checkGroupAlive ?? _isProcessGroupAlive,
  };
  const child = spawn(invocation.command, invocation.argv, {
    cwd: invocation.cwd,
    env: invocation.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  return _awaitHarborChildExit(child, invocation.signal, timing);
}

/** Tracks native Harbor process settlement, abort linkage, and creator exit. */
export type OuterNativeProcessTracker = {
  signal: AbortSignal;
  trackRun: (runPromise: Promise<OuterProcessResult>) => void;
  getSettled: () => Promise<void>;
  areCreatorsStopped: () => boolean;
  isTeardownRequested: () => boolean;
  requestTeardown: () => void;
  detachParentAbort: () => void;
};

/** Links a parent `AbortSignal` to a child `AbortController`. */
function _linkParentAbortController(
  controller: AbortController,
  parentSignal?: AbortSignal,
): () => void {
  const onParentAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(
        parentSignal?.reason ?? new Error("Outer Harbor trial aborted."),
      );
    }
  };
  if (parentSignal?.aborted === true) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }
  return () => {
    parentSignal?.removeEventListener("abort", onParentAbort);
  };
}

/** Creates a tracker for native Harbor process settlement and teardown. */
export function createOuterNativeTracker(
  parentSignal?: AbortSignal,
): OuterNativeProcessTracker {
  const controller = new AbortController();
  const detachParentAbort = _linkParentAbortController(
    controller,
    parentSignal,
  );
  let finished = false;
  let teardownRequested = false;
  let creatorsStopped = true;
  let settledPromise: Promise<void> = Promise.resolve();
  return {
    signal: controller.signal,
    trackRun: (runPromise) => {
      creatorsStopped = false;
      settledPromise = runPromise.then(
        (result) => {
          finished = true;
          creatorsStopped = result.creatorsStopped !== false;
        },
        (error: unknown) => {
          finished = true;
          creatorsStopped = getErrorCode(error) === "ENOENT";
        },
      );
    },
    getSettled: () => {
      return settledPromise;
    },
    areCreatorsStopped: () => {
      return creatorsStopped;
    },
    isTeardownRequested: () => {
      return teardownRequested;
    },
    requestTeardown: () => {
      teardownRequested = true;
      if (!finished && !controller.signal.aborted) {
        controller.abort(new Error("Outer Harbor teardown requested."));
      }
    },
    detachParentAbort,
  };
}
