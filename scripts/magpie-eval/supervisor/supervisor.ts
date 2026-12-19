import { randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BARE_PI_LOCKED_MODEL,
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_CWD,
  validateTaskStdinBytes,
} from "../barePi/barePi.ts";
import { verifyBaseline } from "../baseline/baseline.ts";
import {
  createPinnedOllamaClient,
  PINNED_OLLAMA_ACTIVE_CONTEXT,
  PINNED_OLLAMA_MODEL_DIGEST,
  resolveInstalledPinnedModel,
  resolveLoadedPinnedModel,
} from "../calibration/l2Controls.ts";
import type { OllamaResidencyClient } from "../calibration/l2Controls.ts";
import type { Execution, ReasonCode } from "../evidence/schemas.ts";
import { createMeter } from "../meter/meter.ts";
import type { InitialInput, Meter } from "../meter/meter.ts";
import { startRelay } from "../relay/relay.ts";
import type { Relay } from "../relay/relay.ts";

export type {
  OllamaModelRecord,
  OllamaResidencyClient,
} from "../calibration/l2Controls.ts";
import { SLOT_SCHEMA } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  assertContainerIsolation,
  createDockerDriver,
  WORKER_CGROUP_NAME,
} from "./docker.ts";
import type {
  ContainerIsolationProfile,
  SupervisorDockerDriver,
  WorkerExecHandle,
  WorkerExitSignal,
} from "./docker.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

/** Canonical machine-wide evaluation lock path across all campaign destinations. */
export const DEFAULT_MACHINE_LOCK_PATH = join(
  realpathSync(tmpdir()),
  "avandar-magpie-m2-machine.lock",
);

const DEFAULT_LOCK_PATH = DEFAULT_MACHINE_LOCK_PATH;
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");
const DEFAULT_DRAIN_TIMEOUT_MS = 600_000 as const;
const DEFAULT_STOP_CONFIRM_TIMEOUT_MS = 5_000 as const;
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;

const LOCK_OPEN_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

/** Host monotonic clock interface (real `hrtime.bigint` or fake clock in tests). */
export type MonotonicClock = {
  nowNs: () => bigint;
  setTimer: (delayMs: number, cb: () => void) => { cancel: () => void };
};

/** Exclusive machine-wide campaign lock handle preventing competing runs. */
export type MachineLockHandle = {
  readonly lockPath: string;
  readonly runId: string;
  readonly token: string;
  release: () => Promise<void>;
};

/** Options for acquiring the machine-wide exclusive evaluation lock. */
export type AcquireMachineLockOptions = {
  lockPath?: string;
  runId: string;
};

/** Result of checking or restoring local Ollama model residency before a slot. */
export type ModelResidencyResult = {
  warmState: "warm" | "reloaded";
  reloaded: boolean;
  modelDigest: string;
  activeContext: number;
};

/** Options accepted by `ensureModelResidency`. */
export type EnsureModelResidencyOptions = {
  client: Readonly<OllamaResidencyClient>;
  previouslyWarm: boolean;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
};

/** Options accepted by `runSlot`. */
export type RunSlotOptions = {
  slot: Readonly<Slot>;
  containerId: string;
  input: Uint8Array;
  startNs: bigint;
  deadlineNs?: bigint;
  signal?: AbortSignal;
  upstream?: URL;
  socketPath?: string;
  relayListenHost?: "127.0.0.1" | "0.0.0.0";
  relayListenPort?: number;
  relayAuthToken?: string;
  driver?: Readonly<SupervisorDockerDriver>;
  clock?: Readonly<MonotonicClock>;
  campaignLock?: MachineLockHandle;
  lockPath?: string;
  runId?: string;
  ollamaClient?: Readonly<OllamaResidencyClient>;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
  previouslyWarm?: boolean;
  cgroupName?: string;
  expectedImageDigest?: string;
  isolationProfile?: ContainerIsolationProfile;
  drainTimeoutMs?: number;
  stopConfirmTimeoutMs?: number;
  repoRoot?: string;
  skipBaselineVerify?: boolean;
  validateInitialRequest?: (request: unknown) => void;
  onRelayReady?: (relay: Readonly<Relay>) => void;
};

/** Result returned by `runSlot` once stop confirmation and drain complete. */
export type RunSlotResult = {
  execution: Execution;
  initial?: InitialInput;
  elapsedMs: number;
  terminationLatencyMs: number;
  warmState: "warm" | "reloaded" | "cold" | "unknown";
  reloaded: boolean;
  startedAtUtc: string;
  stopConfirmed: boolean;
  failureReasons: ReasonCode[];
};

/** Options accepted by idempotent `stopSlot`. */
export type StopSlotOptions = {
  driver?: Readonly<SupervisorDockerDriver>;
  cgroupName?: string;
  timeoutMs?: number;
};

const REAL_CLOCK: MonotonicClock = {
  nowNs: () => {
    return process.hrtime.bigint();
  },
  setTimer: (delayMs, cb) => {
    const handle = setTimeout(cb, Math.max(0, delayMs));
    handle.unref();
    return {
      cancel: () => {
        clearTimeout(handle);
      },
    };
  },
};

/** Per-lock serial queue keeping the next slot blocked until drain finishes. */
const SERIAL_LOCK_QUEUES = new WeakMap<MachineLockHandle, Promise<void>>();

/** Tracks containers already confirmed stopped to keep `stopSlot` idempotent. */
const CONFIRMED_STOPPED_CONTAINERS = new Set<string>();

/** Tracks in-flight worker launches per container so stop joins placement first. */
const ACTIVE_CONTAINER_LAUNCHES = new Map<string, Set<WorkerExecHandle>>();

/** Registers an active worker launch handle for `containerId`. */
function _registerContainerLaunch(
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

/** Cancels and joins every pending worker launch continuation for `containerId`. */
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

/**
 * Acquires the machine-wide exclusive campaign lock using `O_CREAT | O_EXCL`.
 * Rejects any competing campaign across all output destinations on this host.
 *
 * @param options Lock path override and campaign `runId`.
 * @returns Handle whose `release()` unlinks the lock file.
 */
export async function acquireMachineLock(
  options: Readonly<AcquireMachineLockOptions>,
): Promise<MachineLockHandle> {
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const token = randomBytes(16).toString("hex");
  let handle;
  try {
    handle = await open(lockPath, LOCK_OPEN_FLAGS, 0o600);
  } catch (error: unknown) {
    throw new Error(
      `Machine-wide evaluation lock is already held at ${lockPath}.`,
      { cause: error },
    );
  }
  let wroteLock = false;
  try {
    const payload = `${JSON.stringify({
      pid: process.pid,
      runId: options.runId,
      token,
      acquiredAtUtc: new Date().toISOString(),
    })}\n`;
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    wroteLock = true;
  } finally {
    await handle.close();
    if (!wroteLock) {
      await unlink(lockPath).catch(() => {});
    }
  }
  let released = false;
  return {
    lockPath,
    runId: options.runId,
    token,
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      await unlink(lockPath).catch(() => {});
    },
  };
}

/**
 * Verifies local model availability, exact pinned digest, and active context
 * length (`131072`) outside slot timing. Warms once before scoring and rewarms
 * only if residency was lost, re-verifying digest and active context after
 * warm-up without flushing caches or evicting other models.
 *
 * @param options Local Ollama client, prior warm state, and digest/context pins.
 * @returns Resulting `warmState`, `reloaded`, `modelDigest`, and `activeContext`.
 */
export async function ensureModelResidency(
  options: Readonly<EnsureModelResidencyOptions>,
): Promise<ModelResidencyResult> {
  const expectedModelDigest =
    options.expectedModelDigest ?? PINNED_OLLAMA_MODEL_DIGEST;
  const expectedActiveContext =
    options.expectedActiveContext ?? PINNED_OLLAMA_ACTIVE_CONTEXT;
  resolveInstalledPinnedModel(await options.client.listTags(), {
    expectedModelDigest,
  });
  const loadedBefore = resolveLoadedPinnedModel(
    await options.client.listRunning(),
    { expectedModelDigest, expectedActiveContext },
  );
  if (loadedBefore !== undefined) {
    return {
      warmState: "warm",
      reloaded: false,
      modelDigest: loadedBefore.modelDigest,
      activeContext: loadedBefore.activeContext,
    };
  }
  await options.client.warmModel();
  resolveInstalledPinnedModel(await options.client.listTags(), {
    expectedModelDigest,
  });
  const loadedAfter = resolveLoadedPinnedModel(
    await options.client.listRunning(),
    { expectedModelDigest, expectedActiveContext },
  );
  if (loadedAfter === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} failed residency verification after warm-up.`,
    );
  }
  return {
    warmState: options.previouslyWarm ? "reloaded" : "warm",
    reloaded: options.previouslyWarm,
    modelDigest: loadedAfter.modelDigest,
    activeContext: loadedAfter.activeContext,
  };
}

/** Freezes, kills, confirms empty, and (only if confirmed) unfreezes worker cgroup. */
async function _stopWorkerCgroup(options: {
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
  const confirmed = await _stopWorkerCgroup({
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

/** Enqueues `work` onto `lock`'s serial queue so slots never overlap drain. */
async function _runSeriallyOnLock<T>(
  lock: MachineLockHandle,
  work: () => Promise<T>,
): Promise<T> {
  const previous = SERIAL_LOCK_QUEUES.get(lock) ?? Promise.resolve();
  let releaseNext: (() => void) | undefined;
  const currentDone = new Promise<void>((resolvePromise) => {
    releaseNext = resolvePromise;
  });
  SERIAL_LOCK_QUEUES.set(
    lock,
    previous.then(() => {
      return currentDone;
    }),
  );
  await previous;
  try {
    return await work();
  } finally {
    releaseNext?.();
  }
}

/** Drains any in-flight upstream response using the injected monotonic clock. */
async function _drainRelayWithClock(
  relay: Readonly<Relay>,
  clock: Readonly<MonotonicClock>,
  drainTimeoutMs: number,
): Promise<boolean> {
  let timer: { cancel: () => void } | undefined;
  try {
    await Promise.race([
      relay.drain(),
      new Promise<never>((_resolvePromise, reject) => {
        timer = clock.setTimer(drainTimeoutMs, () => {
          reject(
            new Error(`Upstream drain timed out after ${drainTimeoutMs} ms.`),
          );
        });
      }),
    ]);
    return false;
  } catch {
    await relay.close();
    return true;
  } finally {
    timer?.cancel();
  }
}

type SupervisedExecOutcome = {
  exitCode: number | null;
  signal: WorkerExitSignal | null;
  supervisorTimeout: boolean;
  elapsedMs: number;
  terminationLatencyMs: number;
  stopConfirmed: boolean;
};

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
  ];
  const abortRacer =
    signal === undefined
      ? undefined
      : _createAbortRacer({ signal, clock, relay, meter });
  if (abortRacer !== undefined) {
    racers.push(abortRacer.promise);
  }
  try {
    return await Promise.race(racers);
  } finally {
    deadlineTimer?.cancel();
    abortRacer?.cleanup();
  }
}

/** Resolves final exit code/signal after confirmed timeout shutdown without hanging. */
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

type DispatchWorkerOptions = {
  slot: Readonly<Slot>;
  containerId: string;
  cgroupName: string;
  input: Buffer;
  preCallLagNs: bigint;
  deadlineNs?: bigint;
  signal?: AbortSignal;
  clock: Readonly<MonotonicClock>;
  driver: Readonly<SupervisorDockerDriver>;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
};

type ExecuteDeadlineOptions = DispatchWorkerOptions & {
  stopConfirmTimeoutMs: number;
};

/** Computes exact elapsed milliseconds without clamping overdue exits into budget. */
function _computeElapsedMs(options: {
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

/** Resolves contract start, absolute monotonic deadline, and remaining ns. */
function _resolveDispatchDeadline(options: {
  slot: Readonly<Slot>;
  preCallLagNs: bigint;
  explicitDeadlineNs?: bigint;
  clock: Readonly<MonotonicClock>;
}): {
  budgetNs: bigint;
  budgetMs: number;
  contractStartNs: bigint;
  deadlineNs: bigint;
  nowNs: bigint;
  remainingNs: bigint;
} {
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
  const stopConfirmed = await _stopWorkerCgroup({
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

type ResolvedSlotTiming = {
  budgetNs: bigint;
  budgetMs: number;
  contractStartNs: bigint;
  deadlineNs: bigint;
  nowNs: bigint;
  remainingNs: bigint;
};

/** Launches a tracked worker handle and races exit, deadline, and abort. */
async function _launchAndSettleWorker(
  options: Readonly<ExecuteDeadlineOptions>,
  timing: Readonly<ResolvedSlotTiming>,
): Promise<SupervisedExecOutcome> {
  const remainingMs = Number((timing.remainingNs + 999_999n) / 1_000_000n);
  CONFIRMED_STOPPED_CONTAINERS.delete(options.containerId);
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
  const unregisterLaunch = _registerContainerLaunch(
    options.containerId,
    handle,
  );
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
    const cancelRes = await handle.cancelLaunch?.().catch(() => {
      return false;
    });
    if (cancelRes === false) {
      launchJoined = false;
    }
  }
  const waitRes = await handle.waitLaunchSettled?.().catch(() => {
    return false;
  });
  if (waitRes === false) {
    launchJoined = false;
  }
  return _stopWorkerCgroup({
    driver: options.driver,
    containerId: options.containerId,
    cgroupName: options.cgroupName,
    timeoutMs: options.stopConfirmTimeoutMs,
    launchJoined,
  });
}

/** Joins launch continuations, stops cgroup, and computes non-clamped elapsed. */
async function _finalizeRacedWorker(input: {
  options: Readonly<ExecuteDeadlineOptions>;
  timing: Readonly<ResolvedSlotTiming>;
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
    elapsedMs: _computeElapsedMs({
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

/** Executes the worker under one absolute monotonic deadline and confirms shutdown. */
async function _executeUnderDeadline(
  options: Readonly<ExecuteDeadlineOptions>,
): Promise<SupervisedExecOutcome> {
  const timing = _resolveDispatchDeadline({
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
      elapsedMs: _computeElapsedMs({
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

/** Returns true iff an optional `AbortSignal` has fired (avoids stale narrowing across `await`). */
function _isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Verifies baseline pins, container isolation, worker cgroup, and residency. */
async function _preflightSlot(options: {
  runOptions: Readonly<RunSlotOptions>;
  driver: Readonly<SupervisorDockerDriver>;
  upstream: URL;
  cgroupName: string;
}): Promise<ModelResidencyResult | undefined> {
  const { runOptions, driver, upstream, cgroupName } = options;
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  if (runOptions.skipBaselineVerify !== true) {
    await verifyBaseline(runOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  }
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const inspection = await driver.inspectContainer(runOptions.containerId);
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const profile =
    runOptions.isolationProfile ??
    (runOptions.slot.tier === "outer" ? "harbor-main" : "inner");
  assertContainerIsolation(inspection, runOptions.expectedImageDigest, {
    profile,
  });
  await driver.verifyWorkerCgroup(runOptions.containerId, cgroupName);
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const ollamaClient =
    runOptions.ollamaClient ?? (await createPinnedOllamaClient(upstream));
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const residency = await ensureModelResidency({
    client: ollamaClient,
    previouslyWarm: runOptions.previouslyWarm ?? false,
    expectedModelDigest: runOptions.expectedModelDigest,
    expectedActiveContext: runOptions.expectedActiveContext,
  });
  return _isAborted(runOptions.signal) ? undefined : residency;
}

/** Starts the slot relay wired directly into the slot's accounting `meter`. */
function _startSlotRelay(options: {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  upstream: URL;
  drainTimeoutMs: number;
  meter: Readonly<Meter>;
}): Promise<Relay> {
  const { runOptions, slot, upstream, drainTimeoutMs, meter } = options;
  return startRelay({
    upstream,
    arm: slot.arm,
    socketPath: runOptions.socketPath,
    listenHost: runOptions.relayListenHost,
    listenPort: runOptions.relayListenPort,
    authToken: runOptions.relayAuthToken,
    drainTimeoutMs,
    root: runOptions.repoRoot,
    validateInitialRequest: runOptions.validateInitialRequest,
    begin: () => {},
    observe: () => {},
    onRequestStart: (event) => {
      meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      meter.onRequestEnd(event);
    },
  });
}

/** Safely extracts `meter.initial()` if at least one request began. */
function _tryReadInitial(meter: Readonly<Meter>): InitialInput | undefined {
  try {
    return meter.initial();
  } catch {
    return undefined;
  }
}

/** Assembles the final `RunSlotResult` after stop confirmation and drain. */
function _assembleSlotResult(options: {
  execOutcome: Readonly<SupervisedExecOutcome>;
  residency: Readonly<ModelResidencyResult>;
  meter: Readonly<Meter>;
  startedAtUtc: string;
  drainFailed: boolean;
}): RunSlotResult {
  const { execOutcome, residency, meter, startedAtUtc, drainFailed } = options;
  meter.recordProcessExit({
    exitCode: execOutcome.exitCode,
    signal: execOutcome.signal,
    supervisorTimeout: execOutcome.supervisorTimeout,
    nativeTimeout: false,
    stopConfirmed: execOutcome.stopConfirmed,
    drainFailed,
  });
  return {
    execution: meter.finish(),
    initial: _tryReadInitial(meter),
    elapsedMs: execOutcome.elapsedMs,
    terminationLatencyMs: execOutcome.terminationLatencyMs,
    warmState: residency.warmState,
    reloaded: residency.reloaded,
    startedAtUtc,
    stopConfirmed: execOutcome.stopConfirmed,
    failureReasons: meter.getFailureReasons(),
  };
}

type ResolvedSlotRuntime = {
  driver: Readonly<SupervisorDockerDriver>;
  clock: Readonly<MonotonicClock>;
  upstream: URL;
  cgroupName: string;
  drainTimeoutMs: number;
  stopConfirmTimeoutMs: number;
};

/** Resolves default runtime hooks and validates `startNs` against host clock. */
function _resolveSlotRuntime(
  options: Readonly<RunSlotOptions>,
): ResolvedSlotRuntime {
  const clock = options.clock ?? REAL_CLOCK;
  if (options.startNs > clock.nowNs()) {
    throw new Error("startNs cannot be ahead of the host monotonic clock.");
  }
  return {
    driver: options.driver ?? createDockerDriver(),
    clock,
    upstream: options.upstream ?? DEFAULT_UPSTREAM_URL,
    cgroupName: options.cgroupName ?? WORKER_CGROUP_NAME,
    drainTimeoutMs: options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
    stopConfirmTimeoutMs:
      options.stopConfirmTimeoutMs ?? DEFAULT_STOP_CONFIRM_TIMEOUT_MS,
  };
}

type RunSlotWithRelayOptions = {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  rt: Readonly<ResolvedSlotRuntime>;
  residency: Readonly<ModelResidencyResult>;
  validatedInput: Buffer;
  preCallLagNs: bigint;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
};

/** Builds a confirmed-stopped result when cancelled or expired before launch. */
async function _buildPreDispatchStoppedResult(options: {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  rt: Readonly<ResolvedSlotRuntime>;
  timedOut: boolean;
  elapsedMs: number;
}): Promise<RunSlotResult> {
  const { runOptions, slot, rt, timedOut, elapsedMs } = options;
  const startedAtUtc = new Date().toISOString();
  const stopStartNs = rt.clock.nowNs();
  const stopConfirmed = await _stopWorkerCgroup({
    driver: rt.driver,
    containerId: runOptions.containerId,
    cgroupName: rt.cgroupName,
    timeoutMs: rt.stopConfirmTimeoutMs,
  });
  const terminationLatencyMs = Math.max(
    0,
    Number((rt.clock.nowNs() - stopStartNs) / 1_000_000n),
  );
  const meter = createMeter(slot.arm);
  meter.markDeliveryCut();
  meter.recordProcessExit({
    exitCode: null,
    signal: timedOut ? null : "SIGTERM",
    supervisorTimeout: timedOut,
    nativeTimeout: false,
    stopConfirmed,
    drainFailed: false,
  });
  return {
    execution: meter.finish(),
    initial: undefined,
    elapsedMs,
    terminationLatencyMs,
    warmState: "unknown",
    reloaded: false,
    startedAtUtc,
    stopConfirmed,
    failureReasons: meter.getFailureReasons(),
  };
}

/** Executes, drains, and finalizes one relay-backed slot inside `try/finally`. */
async function _runSlotWithRelay(
  options: Readonly<RunSlotWithRelayOptions>,
): Promise<RunSlotResult> {
  const { runOptions, slot, rt, residency, validatedInput, preCallLagNs } =
    options;
  const startedAtUtc = new Date().toISOString();
  try {
    const execOutcome = await _executeUnderDeadline({
      slot,
      containerId: runOptions.containerId,
      cgroupName: rt.cgroupName,
      input: validatedInput,
      preCallLagNs,
      deadlineNs: runOptions.deadlineNs,
      signal: runOptions.signal,
      clock: rt.clock,
      driver: rt.driver,
      relay: options.relay,
      meter: options.meter,
      stopConfirmTimeoutMs: rt.stopConfirmTimeoutMs,
    });
    const drainFailed = await _drainRelayWithClock(
      options.relay,
      rt.clock,
      rt.drainTimeoutMs,
    );
    return _assembleSlotResult({
      execOutcome,
      residency,
      meter: options.meter,
      startedAtUtc,
      drainFailed,
    });
  } finally {
    await options.relay.close();
  }
}

/** Checks pre-launch abort/expiry and returns a stopped result when skipped. */
function _checkPreDispatchSkip(options: {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  rt: Readonly<ResolvedSlotRuntime>;
  preCallLagNs: bigint;
}): Promise<RunSlotResult> | undefined {
  const { runOptions, slot, rt, preCallLagNs } = options;
  const timing = _resolveDispatchDeadline({
    slot,
    preCallLagNs,
    explicitDeadlineNs: runOptions.deadlineNs,
    clock: rt.clock,
  });
  if (!_isAborted(runOptions.signal) && timing.remainingNs > 0n) {
    return undefined;
  }
  const timedOut = timing.remainingNs <= 0n;
  return _buildPreDispatchStoppedResult({
    runOptions,
    slot,
    rt,
    timedOut,
    elapsedMs: _computeElapsedMs({
      rawElapsedNs: timing.nowNs - timing.contractStartNs,
      budgetNs: timing.budgetNs,
      budgetMs: timing.budgetMs,
      timedOut,
    }),
  });
}

/** Starts slot meter/relay and executes one preflighted slot. */
async function _startAndRunPreflightedSlot(input: {
  options: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  rt: Readonly<ResolvedSlotRuntime>;
  residency: Readonly<ModelResidencyResult>;
  validatedInput: Buffer;
  preCallLagNs: bigint;
}): Promise<RunSlotResult> {
  const { options, slot, rt, residency, validatedInput, preCallLagNs } = input;
  const meter = createMeter(slot.arm);
  const relay = await _startSlotRelay({
    runOptions: options,
    slot,
    upstream: rt.upstream,
    drainTimeoutMs: rt.drainTimeoutMs,
    meter,
  });
  options.onRelayReady?.(relay);
  return _runSlotWithRelay({
    runOptions: options,
    slot,
    rt,
    residency,
    validatedInput,
    preCallLagNs,
    relay,
    meter,
  });
}

/** Runs one preflighted slot inside an already-acquired serial lock boundary. */
async function _executeLockedSlot(
  options: Readonly<RunSlotOptions>,
  slot: Readonly<Slot>,
  validatedInput: Buffer,
  preCallLagNs: bigint,
): Promise<RunSlotResult> {
  const rt = _resolveSlotRuntime(options);
  const earlySkip = _checkPreDispatchSkip({
    runOptions: options,
    slot,
    rt,
    preCallLagNs,
  });
  if (earlySkip !== undefined) {
    return earlySkip;
  }
  const residency = await _preflightSlot({
    runOptions: options,
    driver: rt.driver,
    upstream: rt.upstream,
    cgroupName: rt.cgroupName,
  });
  if (residency === undefined || _isAborted(options.signal)) {
    return _buildPreDispatchStoppedResult({
      runOptions: options,
      slot,
      rt,
      timedOut: false,
      elapsedMs: 0,
    });
  }
  return _startAndRunPreflightedSlot({
    options,
    slot,
    rt,
    residency,
    validatedInput,
    preCallLagNs,
  });
}

/**
 * Supervises one ready evaluation slot from dispatch through hard deadline,
 * cgroup freeze/kill confirmation, upstream measurement drain, and accounting.
 * Holds the machine-wide serial gate until accounting completes so the next
 * slot cannot dispatch while a prior slot is draining.
 *
 * @param options Slot contract, container ID, raw stdin bytes, host `startNs`, and runtime hooks.
 * @returns Validated `Execution`, optional `InitialInput`, timing, residency, and stop status.
 */
export async function runSlot(
  options: Readonly<RunSlotOptions>,
): Promise<RunSlotResult> {
  const slot = SLOT_SCHEMA.parse(options.slot);
  const validatedInput = validateTaskStdinBytes(options.input);
  const clock = options.clock ?? REAL_CLOCK;
  const entryNowNs = clock.nowNs();
  if (options.startNs > entryNowNs) {
    throw new Error("startNs cannot be ahead of the host monotonic clock.");
  }
  const preCallLagNs = entryNowNs - options.startNs;
  if (options.campaignLock !== undefined) {
    return _runSeriallyOnLock(options.campaignLock, () => {
      return _executeLockedSlot(options, slot, validatedInput, preCallLagNs);
    });
  }
  const ownedLock = await acquireMachineLock({
    lockPath: options.lockPath,
    runId: options.runId ?? `run-${slot.order}`,
  });
  try {
    return await _executeLockedSlot(
      options,
      slot,
      validatedInput,
      preCallLagNs,
    );
  } finally {
    await ownedLock.release();
  }
}
