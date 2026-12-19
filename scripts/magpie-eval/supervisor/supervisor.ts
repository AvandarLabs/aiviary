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
import type { Execution, ReasonCode } from "../evidence/schemas.ts";
import { createMeter } from "../meter/meter.ts";
import type { InitialInput, Meter } from "../meter/meter.ts";
import { resolveLocalUpstream, startRelay } from "../relay/relay.ts";
import type { Relay } from "../relay/relay.ts";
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

/** Minimal local Ollama API client for preflight residency and warm-up checks. */
export type OllamaResidencyClient = {
  listTags: () => Promise<string[]>;
  listRunning: () => Promise<string[]>;
  warmModel: () => Promise<void>;
};

/** Result of checking or restoring local Ollama model residency before a slot. */
export type ModelResidencyResult = {
  warmState: "warm" | "reloaded";
  reloaded: boolean;
};

/** Options accepted by `ensureModelResidency`. */
export type EnsureModelResidencyOptions = {
  client: Readonly<OllamaResidencyClient>;
  previouslyWarm: boolean;
};

/** Options accepted by `runSlot`. */
export type RunSlotOptions = {
  slot: Readonly<Slot>;
  containerId: string;
  input: Uint8Array;
  startNs: bigint;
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

/** Returns true iff a model tag matches the pinned local evaluation model. */
function _matchesPinnedModel(name: string): boolean {
  return name === PINNED_MODEL_ID || name === `${PINNED_MODEL_ID}:latest`;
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

/** Extracts model names from an Ollama `/api/tags` or `/api/ps` JSON body. */
function _extractOllamaModelNames(payload: unknown): string[] {
  const models = (payload as { models?: unknown })?.models;
  if (!Array.isArray(models)) {
    return [];
  }
  return models
    .map((entry) => {
      return typeof (entry as { name?: unknown })?.name === "string"
        ? (entry as { name: string }).name
        : "";
    })
    .filter((name) => {
      return name.length > 0;
    });
}

/** Creates a production local Ollama residency client pinned via `resolveLocalUpstream`. */
async function _createLocalOllamaClient(
  upstream: URL,
): Promise<OllamaResidencyClient> {
  const pinned = await resolveLocalUpstream(upstream);
  const hostLiteral =
    pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const base = `http://${hostLiteral}:${pinned.port}`;
  const fetchJson = async (path: string): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`Local Ollama ${path} returned HTTP ${res.status}.`);
    }
    return res.json();
  };
  return {
    listTags: async () => {
      return _extractOllamaModelNames(await fetchJson("/api/tags"));
    },
    listRunning: async () => {
      return _extractOllamaModelNames(await fetchJson("/api/ps"));
    },
    warmModel: async () => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: PINNED_MODEL_ID,
          stream: false,
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply OK." }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        throw new Error(`Ollama warm-up returned HTTP ${res.status}.`);
      }
    },
  };
}

/**
 * Verifies local model availability and residency outside slot timing. Warms
 * once before scoring and rewarms only if residency was lost, without ever
 * flushing caches or evicting other loaded models.
 *
 * @param options Local Ollama client and whether the model was previously warm.
 * @returns Resulting `warmState` and `reloaded` flags.
 */
export async function ensureModelResidency(
  options: Readonly<EnsureModelResidencyOptions>,
): Promise<ModelResidencyResult> {
  const tags = await options.client.listTags();
  if (!tags.some(_matchesPinnedModel)) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not installed in Ollama.`,
    );
  }
  const runningBefore = await options.client.listRunning();
  if (runningBefore.some(_matchesPinnedModel)) {
    return { warmState: "warm", reloaded: false };
  }
  await options.client.warmModel();
  const runningAfter = await options.client.listRunning();
  if (!runningAfter.some(_matchesPinnedModel)) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} failed residency verification after warm-up.`,
    );
  }
  return options.previouslyWarm
    ? { warmState: "reloaded", reloaded: true }
    : { warmState: "warm", reloaded: false };
}

/** Freezes, kills, confirms empty, and (only if confirmed) unfreezes worker cgroup. */
async function _stopWorkerCgroup(options: {
  driver: Readonly<SupervisorDockerDriver>;
  containerId: string;
  cgroupName: string;
  timeoutMs: number;
}): Promise<boolean> {
  const { driver, containerId, cgroupName, timeoutMs } = options;
  await driver.freezeWorkerCgroup(containerId, cgroupName);
  const { confirmed } = await driver.killWorkerCgroup(
    containerId,
    cgroupName,
    timeoutMs,
  );
  if (!confirmed) {
    return false;
  }
  await driver.unfreezeWorkerCgroup(containerId, cgroupName);
  CONFIRMED_STOPPED_CONTAINERS.add(containerId);
  return true;
}

/**
 * Idempotently freezes, kills all worker-cgroup members (including detached
 * descendants), confirms the worker cgroup is empty, and unfreezes for grading.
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
  if (CONFIRMED_STOPPED_CONTAINERS.has(containerId)) {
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

/** Races worker exit against the host monotonic deadline and cuts delivery. */
async function _raceWorkerAgainstDeadline(options: {
  exitPromise: Promise<{
    exitCode: number | null;
    signal: WorkerExitSignal | null;
  }>;
  remainingMs: number;
  clock: Readonly<MonotonicClock>;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
}): Promise<
  | {
      kind: "exit";
      exit: { exitCode: number | null; signal: WorkerExitSignal | null };
      atNs: bigint;
    }
  | { kind: "timeout"; atNs: bigint }
> {
  const { exitPromise, remainingMs, clock, relay, meter } = options;
  let deadlineTimer: { cancel: () => void } | undefined;
  try {
    return await Promise.race([
      exitPromise.then((exit) => {
        return { kind: "exit" as const, exit, atNs: clock.nowNs() };
      }),
      new Promise<{ kind: "timeout"; atNs: bigint }>((resolvePromise) => {
        deadlineTimer = clock.setTimer(remainingMs, () => {
          relay.cutDelivery();
          meter.markDeliveryCut();
          resolvePromise({ kind: "timeout", atNs: clock.nowNs() });
        });
      }),
    ]);
  } finally {
    deadlineTimer?.cancel();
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

type WorkerRaceResult =
  | {
      kind: "exit";
      exit: { exitCode: number | null; signal: WorkerExitSignal | null };
      atNs: bigint;
    }
  | { kind: "timeout"; atNs: bigint };

type DispatchWorkerOptions = {
  slot: Readonly<Slot>;
  containerId: string;
  cgroupName: string;
  input: Buffer;
  preCallLagNs: bigint;
  clock: Readonly<MonotonicClock>;
  driver: Readonly<SupervisorDockerDriver>;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
};

type ExecuteDeadlineOptions = DispatchWorkerOptions & {
  stopConfirmTimeoutMs: number;
};

/** Launches the worker honoring pre-call lag while excluding preflight/warm-up. */
async function _dispatchAndWaitWorker(
  options: Readonly<DispatchWorkerOptions>,
): Promise<{
  effectiveStartNs: bigint;
  handle: ReturnType<SupervisorDockerDriver["execInWorkerCgroup"]>;
  raceResult: WorkerRaceResult;
}> {
  const {
    slot,
    containerId,
    cgroupName,
    input,
    preCallLagNs,
    clock,
    driver,
    relay,
    meter,
  } = options;
  const budgetNs = BigInt(slot.agentSeconds) * 1_000_000_000n;
  const remainingNs = budgetNs - preCallLagNs;
  const remainingMs = remainingNs > 0n ? Number(remainingNs / 1_000_000n) : 0;
  CONFIRMED_STOPPED_CONTAINERS.delete(containerId);
  const effectiveStartNs = clock.nowNs() - preCallLagNs;
  const handle = driver.execInWorkerCgroup({
    containerId,
    cgroupName,
    argv: buildArmArgv(slot.arm),
    env: buildSterileArmEnv({ arm: slot.arm }),
    cwd: EVAL_CWD,
    input,
    relayUrl: relay.url,
    relaySocketPath: relay.socketPath,
    onStdoutLine: (line) => {
      meter.event(line);
    },
  });
  const raceResult = await _raceWorkerAgainstDeadline({
    exitPromise: handle.exitPromise,
    remainingMs,
    clock,
    relay,
    meter,
  });
  return { effectiveStartNs, handle, raceResult };
}

/** Executes the worker under one host monotonic deadline and confirms shutdown. */
async function _executeUnderDeadline(
  options: Readonly<ExecuteDeadlineOptions>,
): Promise<SupervisedExecOutcome> {
  const { slot, containerId, cgroupName, clock, driver, relay, meter } =
    options;
  const budgetMs = slot.agentSeconds * 1000;
  const { effectiveStartNs, handle, raceResult } =
    await _dispatchAndWaitWorker(options);
  const timedOut = raceResult.kind === "timeout";
  if (!timedOut) {
    relay.cutDelivery();
    meter.markDeliveryCut();
  }
  const stopConfirmed = await _stopWorkerCgroup({
    driver,
    containerId,
    cgroupName,
    timeoutMs: options.stopConfirmTimeoutMs,
  });
  const terminationLatencyMs = Math.max(
    0,
    Number((clock.nowNs() - raceResult.atNs) / 1_000_000n),
  );
  const settled =
    raceResult.kind === "exit"
      ? raceResult.exit
      : await _settleExitAfterTimeout(handle.exitPromise, stopConfirmed);
  const elapsedMs = timedOut
    ? budgetMs
    : Math.min(
        budgetMs,
        Math.max(0, Number((raceResult.atNs - effectiveStartNs) / 1_000_000n)),
      );
  return {
    exitCode: settled.exitCode,
    signal: settled.signal,
    supervisorTimeout: timedOut,
    elapsedMs,
    terminationLatencyMs,
    stopConfirmed,
  };
}

/** Verifies baseline pins, container isolation, worker cgroup, and residency. */
async function _preflightSlot(options: {
  runOptions: Readonly<RunSlotOptions>;
  driver: Readonly<SupervisorDockerDriver>;
  upstream: URL;
  cgroupName: string;
}): Promise<ModelResidencyResult> {
  const { runOptions, driver, upstream, cgroupName } = options;
  if (runOptions.skipBaselineVerify !== true) {
    await verifyBaseline(runOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  }
  const inspection = await driver.inspectContainer(runOptions.containerId);
  const profile =
    runOptions.isolationProfile ??
    (runOptions.slot.tier === "outer" ? "harbor-main" : "inner");
  assertContainerIsolation(inspection, runOptions.expectedImageDigest, {
    profile,
  });
  await driver.verifyWorkerCgroup(runOptions.containerId, cgroupName);
  const ollamaClient =
    runOptions.ollamaClient ?? (await _createLocalOllamaClient(upstream));
  return ensureModelResidency({
    client: ollamaClient,
    previouslyWarm: runOptions.previouslyWarm ?? false,
  });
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

/** Runs one preflighted slot inside an already-acquired serial lock boundary. */
async function _executeLockedSlot(
  options: Readonly<RunSlotOptions>,
  slot: Readonly<Slot>,
  validatedInput: Buffer,
  preCallLagNs: bigint,
): Promise<RunSlotResult> {
  const rt = _resolveSlotRuntime(options);
  const residency = await _preflightSlot({
    runOptions: options,
    driver: rt.driver,
    upstream: rt.upstream,
    cgroupName: rt.cgroupName,
  });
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
