import type { Execution, ReasonCode } from "../evidence/schemas.ts";
import type { InitialInput, Meter } from "../meter/meter.ts";
import type { Relay } from "../relay/relay.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { OllamaResidencyClient } from "../shared/ollamaClient.ts";
import type {
  ContainerIsolationProfile,
  SupervisorDockerDriver,
  WorkerExitSignal,
} from "./docker.ts";

/** Default upstream Ollama endpoint used when none is provided. */
export const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");

/** Default upstream measurement drain timeout in milliseconds. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 600_000 as const;

/** Default worker cgroup stop confirmation timeout in milliseconds. */
export const DEFAULT_STOP_CONFIRM_TIMEOUT_MS = 5_000 as const;

/** Host monotonic clock interface (real `hrtime.bigint` or fake in tests). */
export type MonotonicClock = {
  nowNs: () => bigint;
  setTimer: (delayMs: number, callback: () => void) => { cancel: () => void };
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

/** Result of checking or restoring local Ollama model residency. */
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

/** Outcome produced by racing a supervised worker against its deadline. */
export type SupervisedExecOutcome = {
  exitCode: number | null;
  signal: WorkerExitSignal | null;
  supervisorTimeout: boolean;
  elapsedMs: number;
  terminationLatencyMs: number;
  stopConfirmed: boolean;
};

/** Options for executing a supervised worker under a monotonic deadline. */
export type ExecuteDeadlineOptions = {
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
  stopConfirmTimeoutMs: number;
};

/** Resolved absolute monotonic timing bounds for one slot dispatch. */
export type DispatchDeadlineTiming = {
  budgetNs: bigint;
  budgetMs: number;
  contractStartNs: bigint;
  deadlineNs: bigint;
  nowNs: bigint;
  remainingNs: bigint;
};

/** Resolved runtime hooks and timeouts for executing one slot. */
export type SlotRuntime = {
  driver: Readonly<SupervisorDockerDriver>;
  clock: Readonly<MonotonicClock>;
  upstream: URL;
  cgroupName: string;
  drainTimeoutMs: number;
  stopConfirmTimeoutMs: number;
};

/** Production host monotonic clock backed by `process.hrtime.bigint`. */
export const REAL_CLOCK: MonotonicClock = {
  nowNs: () => {
    return process.hrtime.bigint();
  },
  setTimer: (delayMs, callback) => {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    handle.unref();
    return {
      cancel: () => {
        clearTimeout(handle);
      },
    };
  },
};
