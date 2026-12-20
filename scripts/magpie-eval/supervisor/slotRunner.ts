import { validateTaskStdinBytes } from "../barePi/barePi.ts";
import { createMeter } from "../meter/meter.ts";
import type { InitialInput, Meter } from "../meter/meter.ts";
import { startRelay } from "../relay/relay.ts";
import type { Relay } from "../relay/relay.ts";
import { SLOT_SCHEMA } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createDockerDriver, WORKER_CGROUP_NAME } from "./docker.ts";
import { acquireMachineLock, runSeriallyOnLock } from "./machineLock.ts";
import { preflightSlot } from "./residency.ts";
import {
  buildDispatchDeadline,
  getElapsedMs,
  executeUnderDeadline,
} from "./slotDeadline.ts";
import { stopWorkerCgroup } from "./slotStop.ts";
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_STOP_CONFIRM_TIMEOUT_MS,
  DEFAULT_UPSTREAM_URL,
  REAL_CLOCK,
} from "./supervisorTypes.ts";
import type {
  ModelResidencyResult,
  MonotonicClock,
  RunSlotOptions,
  RunSlotResult,
  SlotRuntime,
  SupervisedExecOutcome,
} from "./supervisorTypes.ts";

/** Returns true iff an optional `AbortSignal` has fired across awaits. */
function _isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Drains any in-flight upstream response using the monotonic clock. */
async function _drainRelayWithClock(
  relay: Readonly<Relay>,
  clock: Readonly<MonotonicClock>,
  drainTimeoutMs: number,
): Promise<boolean> {
  let timer: { cancel: () => void } | undefined;
  try {
    await Promise.race([
      relay.drain(),
      new Promise<never>((_resolvePromise, rejectPromise) => {
        timer = clock.setTimer(drainTimeoutMs, () => {
          rejectPromise(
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

/** Builds default runtime hooks and validates `startNs` against host clock. */
function _buildSlotRuntime(options: Readonly<RunSlotOptions>): SlotRuntime {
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

/** Builds a confirmed-stopped result when cancelled or expired early. */
async function _buildPreDispatchStoppedResult(options: {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  runtime: Readonly<SlotRuntime>;
  timedOut: boolean;
  elapsedMs: number;
}): Promise<RunSlotResult> {
  const { runOptions, slot, runtime, timedOut, elapsedMs } = options;
  const startedAtUtc = new Date().toISOString();
  const stopStartNs = runtime.clock.nowNs();
  const stopConfirmed = await stopWorkerCgroup({
    driver: runtime.driver,
    containerId: runOptions.containerId,
    cgroupName: runtime.cgroupName,
    timeoutMs: runtime.stopConfirmTimeoutMs,
  });
  const terminationLatencyMs = Math.max(
    0,
    Number((runtime.clock.nowNs() - stopStartNs) / 1_000_000n),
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

/** Executes, drains, and finalizes one relay-backed slot safely. */
async function _runSlotWithRelay(options: {
  runOptions: Readonly<RunSlotOptions>;
  slot: Readonly<Slot>;
  runtime: Readonly<SlotRuntime>;
  residency: Readonly<ModelResidencyResult>;
  validatedInput: Buffer;
  preCallLagNs: bigint;
  relay: Readonly<Relay>;
  meter: Readonly<Meter>;
}): Promise<RunSlotResult> {
  const { runOptions, slot, runtime, residency, validatedInput, preCallLagNs } =
    options;
  const startedAtUtc = new Date().toISOString();
  try {
    const execOutcome = await executeUnderDeadline({
      slot,
      containerId: runOptions.containerId,
      cgroupName: runtime.cgroupName,
      input: validatedInput,
      preCallLagNs,
      deadlineNs: runOptions.deadlineNs,
      signal: runOptions.signal,
      clock: runtime.clock,
      driver: runtime.driver,
      relay: options.relay,
      meter: options.meter,
      stopConfirmTimeoutMs: runtime.stopConfirmTimeoutMs,
    });
    const drainFailed = await _drainRelayWithClock(
      options.relay,
      runtime.clock,
      runtime.drainTimeoutMs,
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
  runtime: Readonly<SlotRuntime>;
  preCallLagNs: bigint;
}): Promise<RunSlotResult> | undefined {
  const { runOptions, slot, runtime, preCallLagNs } = options;
  const timing = buildDispatchDeadline({
    slot,
    preCallLagNs,
    explicitDeadlineNs: runOptions.deadlineNs,
    clock: runtime.clock,
  });
  if (!_isAborted(runOptions.signal) && timing.remainingNs > 0n) {
    return undefined;
  }
  const timedOut = timing.remainingNs <= 0n;
  return _buildPreDispatchStoppedResult({
    runOptions,
    slot,
    runtime,
    timedOut,
    elapsedMs: getElapsedMs({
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
  runtime: Readonly<SlotRuntime>;
  residency: Readonly<ModelResidencyResult>;
  validatedInput: Buffer;
  preCallLagNs: bigint;
}): Promise<RunSlotResult> {
  const { options, slot, runtime, residency, validatedInput, preCallLagNs } =
    input;
  const meter = createMeter(slot.arm);
  const relay = await _startSlotRelay({
    runOptions: options,
    slot,
    upstream: runtime.upstream,
    drainTimeoutMs: runtime.drainTimeoutMs,
    meter,
  });
  options.onRelayReady?.(relay);
  return _runSlotWithRelay({
    runOptions: options,
    slot,
    runtime,
    residency,
    validatedInput,
    preCallLagNs,
    relay,
    meter,
  });
}

/** Runs one preflighted slot inside an acquired serial lock boundary. */
async function _executeLockedSlot(
  options: Readonly<RunSlotOptions>,
  slot: Readonly<Slot>,
  validatedInput: Buffer,
  preCallLagNs: bigint,
): Promise<RunSlotResult> {
  const runtime = _buildSlotRuntime(options);
  const earlySkip = _checkPreDispatchSkip({
    runOptions: options,
    slot,
    runtime,
    preCallLagNs,
  });
  if (earlySkip !== undefined) {
    return earlySkip;
  }
  const residency = await preflightSlot({
    runOptions: options,
    driver: runtime.driver,
    upstream: runtime.upstream,
    cgroupName: runtime.cgroupName,
  });
  if (residency === undefined || _isAborted(options.signal)) {
    return _buildPreDispatchStoppedResult({
      runOptions: options,
      slot,
      runtime,
      timedOut: false,
      elapsedMs: 0,
    });
  }
  return _startAndRunPreflightedSlot({
    options,
    slot,
    runtime,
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
 * @param options Slot contract, container ID, raw stdin bytes, host `startNs`,
 *   and runtime hooks.
 * @returns Validated `Execution`, optional `InitialInput`, timing, residency,
 *   and stop status.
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
    return runSeriallyOnLock(options.campaignLock, () => {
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
