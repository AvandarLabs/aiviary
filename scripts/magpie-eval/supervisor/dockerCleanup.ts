import type {
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
  WorkerExecHandle,
} from "./dockerTypes.ts";

/** Internal mutable state shared across one gated worker lifecycle. */
export type GatedLifecycleState = {
  cancelled: boolean;
  launchUnconfirmed: boolean;
  cleanupConfirmed: boolean;
  cancelDeadlineMs?: number;
  gateAbortController: AbortController;
  workerPid?: string;
  child?: GatedWorkerSpawnHandle;
  placementPromise?: Promise<void>;
  cancelPromise?: Promise<boolean>;
};

/** Aborts the pending gate FIFO open controller idempotently. */
export function abortGateOpen(
  state: GatedLifecycleState,
  reason: string,
): void {
  if (!state.gateAbortController.signal.aborted) {
    state.gateAbortController.abort(new Error(reason));
  }
}

/** Awaits promise settlement within `timeoutMs`, returning false on timeout. */
async function _awaitBoundedSettlement(
  promise: Promise<unknown> | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (promise === undefined) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => {
          return true;
        },
        () => {
          return true;
        },
      ),
      new Promise<boolean>((resolvePromise) => {
        timer = setTimeout(() => {
          resolvePromise(false);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Runs one cleanup op, returning true only when it resolves cleanly. */
async function _runConfirmedCleanupTask(
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch {
    return false;
  }
}

/** Starts FIFO unlink and optional worker-PID kill under shared execOptions. */
function _startCleanupTasks(options: {
  state: Readonly<GatedLifecycleState>;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  execOptions: Readonly<{ timeoutMs: number; signal: AbortSignal }>;
}): Array<Promise<boolean>> {
  const workerPid = options.state.workerPid;
  return [
    _runConfirmedCleanupTask(() => {
      return options.ops.unlinkGateFifo(
        options.containerId,
        options.gateFifoPath,
        options.execOptions,
      );
    }),
    ...(workerPid === undefined
      ? []
      : [
          _runConfirmedCleanupTask(() => {
            return options.ops.killGatedWorkerPid(
              options.containerId,
              workerPid,
              options.execOptions,
            );
          }),
        ]),
  ];
}

/** Awaits boolean cleanup tasks under `timeoutMs`, reporting settlement. */
async function _awaitBoundedCleanupOutcome(
  tasks: ReadonlyArray<Promise<boolean>>,
  timeoutMs: number,
): Promise<{ settled: boolean; confirmed: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.all(tasks).then((outcomes) => {
        return { settled: true, confirmed: outcomes.every(Boolean) };
      }),
      new Promise<{ settled: boolean; confirmed: boolean }>(
        (resolvePromise) => {
          timer = setTimeout(() => {
            resolvePromise({ settled: false, confirmed: false });
          }, timeoutMs);
          timer.unref();
        },
      ),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Kills any gated worker PID, unlinks its FIFO, and kills the local child
 * under one bounded deadline.
 */
export async function cleanupCancelledOrFailedLaunch(options: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  deadlineMs: number;
}): Promise<boolean> {
  const { state, ops, containerId, gateFifoPath, deadlineMs } = options;
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  try {
    if (remainingMs === 0) {
      state.cleanupConfirmed = false;
      state.launchUnconfirmed = true;
      return false;
    }
    const cleanupAbort = new AbortController();
    const tasks = _startCleanupTasks({
      state,
      ops,
      containerId,
      gateFifoPath,
      execOptions: { timeoutMs: remainingMs, signal: cleanupAbort.signal },
    });
    const outcome = await _awaitBoundedCleanupOutcome(tasks, remainingMs);
    if (!outcome.settled) {
      cleanupAbort.abort(new Error("Gated launch cleanup timed out."));
    }
    if (!outcome.settled || !outcome.confirmed) {
      state.cleanupConfirmed = false;
      state.launchUnconfirmed = true;
      return false;
    }
    state.cleanupConfirmed = true;
    return true;
  } finally {
    state.child?.kill("SIGKILL");
  }
}

/** Joins pending launch promises under one deadline, flagging timeout. */
async function _joinLaunchPromisesUntil(
  state: GatedLifecycleState,
  promises: ReadonlyArray<Promise<unknown> | undefined>,
  deadlineMs: number,
): Promise<boolean> {
  const pending = promises.filter((promise): promise is Promise<unknown> => {
    return promise !== undefined;
  });
  if (pending.length === 0) {
    return !state.launchUnconfirmed;
  }
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  const joined = await _awaitBoundedSettlement(
    Promise.allSettled(pending),
    remainingMs,
  );
  if (!joined) {
    state.launchUnconfirmed = true;
  }
  return !state.launchUnconfirmed;
}

/** Executes single-flight cancel and cleanup under one bounded deadline. */
async function _executeBoundedCancelLaunch(input: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  fifoPromise: Promise<void>;
  gateJoinTimeoutMs: number;
}): Promise<boolean> {
  const {
    state,
    ops,
    containerId,
    gateFifoPath,
    fifoPromise,
    gateJoinTimeoutMs,
  } = input;
  const deadlineMs = state.cancelDeadlineMs ?? Date.now() + gateJoinTimeoutMs;
  await _joinLaunchPromisesUntil(
    state,
    [fifoPromise, state.placementPromise],
    deadlineMs,
  );
  const cleanupConfirmed = state.cleanupConfirmed
    ? true
    : await cleanupCancelledOrFailedLaunch({
        state,
        ops,
        containerId,
        gateFifoPath,
        deadlineMs,
      });
  const finalJoined = await _joinLaunchPromisesUntil(
    state,
    [state.placementPromise],
    deadlineMs,
  );
  return cleanupConfirmed && finalJoined && !state.launchUnconfirmed;
}

/** Builds bounded `cancelLaunch` and `waitLaunchSettled` continuations. */
export function createGatedLifecycleControls(input: {
  state: GatedLifecycleState;
  ops: Readonly<GatedWorkerLifecycleOps>;
  containerId: string;
  gateFifoPath: string;
  fifoPromise: Promise<void>;
  gateJoinTimeoutMs: number;
}): Pick<WorkerExecHandle, "cancelLaunch" | "waitLaunchSettled"> {
  return {
    cancelLaunch: () => {
      if (input.state.cancelPromise === undefined) {
        input.state.cancelled = true;
        input.state.cancelDeadlineMs = Date.now() + input.gateJoinTimeoutMs;
        abortGateOpen(input.state, "Gated worker launch cancelled.");
        input.state.cancelPromise = _executeBoundedCancelLaunch(input);
      }
      return input.state.cancelPromise;
    },
    waitLaunchSettled: () => {
      return _joinLaunchPromisesUntil(
        input.state,
        [
          input.fifoPromise,
          input.state.placementPromise,
          input.state.cancelPromise,
        ],
        Date.now() + input.gateJoinTimeoutMs,
      );
    },
  };
}
