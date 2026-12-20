import {
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_CWD,
} from "../barePi/barePi.ts";
import type { Meter } from "../meter/meter.ts";
import type { Relay } from "../relay/relay.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { WorkerExecHandle, WorkerExitSignal } from "./docker.ts";
import {
  markContainerRunning,
  registerContainerLaunch,
  stopWorkerCgroup,
} from "./slotStop.ts";
import type {
  DispatchDeadlineTiming,
  ExecuteDeadlineOptions,
  MonotonicClock,
  SupervisedExecOutcome,
} from "./supervisorTypes.ts";

type WorkerRaceResult =
  | {
      kind: "exit";
      exit: { exitCode: number | null; signal: WorkerExitSignal | null };
      atNs: bigint;
    }
  | { kind: "timeout"; atNs: bigint }
  | { kind: "aborted"; atNs: bigint };

/** Creates an abort-racer promise and cleanup callback when `signal` is set. */
function _createAbortRacer(options: {
  signal: AbortSignal;
  clock: Readonly<MonotonicClock>;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
}): { promise: Promise<WorkerRaceResult>; cleanup: () => void } {
  let onAbort!: () => void;
  const promise = new Promise<WorkerRaceResult>((resolvePromise) => {
    onAbort = () => {
      options.relay.cutDelivery();
      options.meter.markDeliveryCut();
      resolvePromise({ kind: "aborted", atNs: options.clock.nowNs() });
    };
    if (options.signal.aborted) {
      onAbort();
      return;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      options.signal.removeEventListener("abort", onAbort);
    },
  };
}

/** Races worker exit against the host monotonic deadline and abort signal. */
async function _raceWorkerAgainstDeadline(options: {
  exitPromise: Promise<{
    exitCode: number | null;
    signal: WorkerExitSignal | null;
  }>;
  remainingMs: number;
  clock: Readonly<MonotonicClock>;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
  signal?: AbortSignal;
}): Promise<WorkerRaceResult> {
  const { exitPromise, remainingMs, clock, relay, meter, signal } = options;
  let deadlineTimer: { cancel: () => void } | undefined;
  const abortRacer =
    signal === undefined
      ? undefined
      : _createAbortRacer({ signal, clock, relay, meter });
  const racers: Array<Promise<WorkerRaceResult>> = [
    exitPromise.then((exit) => {
      return { kind: "exit" as const, exit, atNs: clock.nowNs() };
    }),
    new Promise<WorkerRaceResult>((resolvePromise) => {
      deadlineTimer = clock.setTimer(remainingMs, () => {
        relay.cutDelivery();
        meter.markDeliveryCut();
        resolvePromise({ kind: "timeout", atNs: clock.nowNs() });
      });
    }),
    ...(abortRacer === undefined ? [] : [abortRacer.promise]),
  ];
  try {
    return await Promise.race(racers);
  } finally {
    deadlineTimer?.cancel();
    abortRacer?.cleanup();
  }
}

/** Resolves final exit code/signal after confirmed timeout shutdown. */
async function _settleExitAfterTimeout(
  exitPromise: Promise<{
    exitCode: number | null;
    signal: WorkerExitSignal | null;
  }>,
  stopConfirmed: boolean,
): Promise<{ exitCode: number | null; signal: WorkerExitSignal | null }> {
  if (!stopConfirmed) {
    return { exitCode: null, signal: null };
  }
  let settleTimer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      exitPromise,
      new Promise<{ exitCode: null; signal: "SIGKILL" }>((resolvePromise) => {
        settleTimer = setTimeout(() => {
          resolvePromise({ exitCode: null, signal: "SIGKILL" });
        }, 250);
        settleTimer.unref();
      }),
    ]);
  } finally {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
    }
  }
}

/** Computes exact elapsed milliseconds without clamping overdue exits. */
export function getElapsedMs(options: {
  rawElapsedNs: bigint;
  budgetNs: bigint;
  budgetMs: number;
  timedOut: boolean;
}): number {
  const { rawElapsedNs, budgetNs, budgetMs, timedOut } = options;
  if (rawElapsedNs > budgetNs) {
    return Number((rawElapsedNs + 999_999n) / 1_000_000n);
  }
  const floored = Math.max(0, Number(rawElapsedNs / 1_000_000n));
  return timedOut ? Math.max(budgetMs, floored) : floored;
}

/** Builds contract start, absolute monotonic deadline, and remaining ns. */
export function buildDispatchDeadline(options: {
  slot: Readonly<Slot>;
  preCallLagNs: bigint;
  explicitDeadlineNs?: bigint;
  clock: Readonly<MonotonicClock>;
}): DispatchDeadlineTiming {
  const budgetMs = options.slot.agentSeconds * 1000;
  const budgetNs = BigInt(options.slot.agentSeconds) * 1_000_000_000n;
  const nowNs = options.clock.nowNs();
  const contractStartNs =
    options.explicitDeadlineNs !== undefined
      ? options.explicitDeadlineNs - budgetNs
      : nowNs - options.preCallLagNs;
  const deadlineNs = options.explicitDeadlineNs ?? contractStartNs + budgetNs;
  return {
    budgetNs,
    budgetMs,
    contractStartNs,
    deadlineNs,
    nowNs,
    remainingNs: deadlineNs - nowNs,
  };
}

/** Stops cgroup without spawning worker when cancelled or already expired. */
async function _finalizeSkippedDispatch(options: {
  execOptions: Readonly<ExecuteDeadlineOptions>;
  timedOut: boolean;
  elapsedMs: number;
  atNs: bigint;
}): Promise<SupervisedExecOutcome> {
  const { execOptions, timedOut, elapsedMs, atNs } = options;
  execOptions.relay.cutDelivery();
  execOptions.meter.markDeliveryCut();
  const stopConfirmed = await stopWorkerCgroup({
    driver: execOptions.driver,
    containerId: execOptions.containerId,
    cgroupName: execOptions.cgroupName,
    timeoutMs: execOptions.stopConfirmTimeoutMs,
  });
  const terminationLatencyMs = Math.max(
    0,
    Number((execOptions.clock.nowNs() - atNs) / 1_000_000n),
  );
  return {
    exitCode: null,
    signal: timedOut ? null : "SIGTERM",
    supervisorTimeout: timedOut,
    elapsedMs,
    terminationLatencyMs,
    stopConfirmed,
  };
}

/** Stops launch continuations and worker cgroup after a worker race settles. */
async function _stopAfterRace(input: {
  options: Readonly<ExecuteDeadlineOptions>;
  handle: WorkerExecHandle;
  raceResult: WorkerRaceResult;
  timedOut: boolean;
}): Promise<boolean> {
  const { options, handle, raceResult, timedOut } = input;
  if (raceResult.kind === "exit") {
    options.relay.cutDelivery();
    options.meter.markDeliveryCut();
  }
  let launchJoined = true;
  if (timedOut || raceResult.kind === "aborted") {
    const cancelResult = await handle.cancelLaunch?.().catch(() => {
      return false;
    });
    if (cancelResult === false) {
      launchJoined = false;
    }
  }
  const waitResult = await handle.waitLaunchSettled?.().catch(() => {
    return false;
  });
  if (waitResult === false) {
    launchJoined = false;
  }
  return stopWorkerCgroup({
    driver: options.driver,
    containerId: options.containerId,
    cgroupName: options.cgroupName,
    timeoutMs: options.stopConfirmTimeoutMs,
    launchJoined,
  });
}

/** Joins launch continuations, stops cgroup, and computes elapsed ms. */
async function _finalizeRacedWorker(input: {
  options: Readonly<ExecuteDeadlineOptions>;
  timing: Readonly<DispatchDeadlineTiming>;
  handle: WorkerExecHandle;
  raceResult: WorkerRaceResult;
}): Promise<SupervisedExecOutcome> {
  const { options, timing, handle, raceResult } = input;
  const timedOut =
    raceResult.kind === "timeout" || raceResult.atNs > timing.deadlineNs;
  const stopConfirmed = await _stopAfterRace({
    options,
    handle,
    raceResult,
    timedOut,
  });
  const settled =
    raceResult.kind === "exit"
      ? raceResult.exit
      : await _settleExitAfterTimeout(handle.exitPromise, stopConfirmed);
  return {
    exitCode: settled.exitCode,
    signal:
      raceResult.kind === "aborted" && settled.signal === null
        ? "SIGTERM"
        : settled.signal,
    supervisorTimeout: timedOut,
    elapsedMs: getElapsedMs({
      rawElapsedNs: raceResult.atNs - timing.contractStartNs,
      budgetNs: timing.budgetNs,
      budgetMs: timing.budgetMs,
      timedOut,
    }),
    terminationLatencyMs: Math.max(
      0,
      Number((options.clock.nowNs() - raceResult.atNs) / 1_000_000n),
    ),
    stopConfirmed,
  };
}

/** Launches a tracked worker handle and races exit, deadline, and abort. */
async function _launchAndSettleWorker(
  options: Readonly<ExecuteDeadlineOptions>,
  timing: Readonly<DispatchDeadlineTiming>,
): Promise<SupervisedExecOutcome> {
  const remainingMs = Number((timing.remainingNs + 999_999n) / 1_000_000n);
  markContainerRunning(options.containerId);
  const handle = options.driver.execInWorkerCgroup({
    containerId: options.containerId,
    cgroupName: options.cgroupName,
    argv: buildArmArgv(options.slot.arm),
    env: buildSterileArmEnv({ arm: options.slot.arm }),
    cwd: EVAL_CWD,
    input: options.input,
    relayUrl: options.relay.url,
    relaySocketPath: options.relay.socketPath,
    onStdoutLine: (line) => {
      options.meter.event(line);
    },
  });
  const unregisterLaunch = registerContainerLaunch(options.containerId, handle);
  try {
    const raceResult = await _raceWorkerAgainstDeadline({
      exitPromise: handle.exitPromise,
      remainingMs,
      clock: options.clock,
      relay: options.relay,
      meter: options.meter,
      signal: options.signal,
    });
    return await _finalizeRacedWorker({ options, timing, handle, raceResult });
  } finally {
    unregisterLaunch();
  }
}

/** Executes the worker under one monotonic deadline and confirms shutdown. */
export async function executeUnderDeadline(
  options: Readonly<ExecuteDeadlineOptions>,
): Promise<SupervisedExecOutcome> {
  const timing = buildDispatchDeadline({
    slot: options.slot,
    preCallLagNs: options.preCallLagNs,
    explicitDeadlineNs: options.deadlineNs,
    clock: options.clock,
  });
  if (options.signal?.aborted === true || timing.remainingNs <= 0n) {
    const timedOut = timing.remainingNs <= 0n;
    return _finalizeSkippedDispatch({
      execOptions: options,
      timedOut,
      elapsedMs: getElapsedMs({
        rawElapsedNs: timing.nowNs - timing.contractStartNs,
        budgetNs: timing.budgetNs,
        budgetMs: timing.budgetMs,
        timedOut,
      }),
      atNs: timing.nowNs,
    });
  }
  return _launchAndSettleWorker(options, timing);
}
