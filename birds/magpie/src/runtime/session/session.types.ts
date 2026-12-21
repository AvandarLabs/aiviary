import type {
  ReadinessOllamaAdapter,
  ReadinessPhase,
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import type { SessionStatusHealth } from "./buildStatus.ts";

/** Readiness phases permitted inside a child Magpie session (never launch). */
export type ChildReadinessPhase = Exclude<ReadinessPhase, "launch">;

/** Sanitized runtime failure latched across child session replacements. */
export type SessionFailure = {
  available: false;
  message: string;
  fix: string;
  code?: string;
  cause?: unknown;
};

/** Handle returned by `SessionClock.setTimeout` supporting unreferencing. */
export type SessionTimerHandle = {
  unref?: () => void;
};

/** Timer abstraction for scheduling and clearing unreferenced idle timers. */
export type SessionClock = {
  setTimeout: (callback: () => void, delayMs: number) => SessionTimerHandle;
  clearTimeout: (handle: SessionTimerHandle) => void;
};

/** Opaque reservation handle identifying one live generation stream. */
export type SessionReservationToken = object;

/** Request arguments supplied to a child session's readiness checker. */
export type SessionCheckRequest = {
  phase: ChildReadinessPhase;
  signal: AbortSignal;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  /** Whether solo warm renewal via `acquire` is permitted for this check. */
  allowRenew?: boolean;
};

/** Async readiness checker bound to a child session. */
export type SessionCheck = (
  request: Readonly<SessionCheckRequest>,
) => Promise<ReadinessResult>;

/** Discriminated outcome of a serialized child session verification step. */
export type SessionCheckOutcome =
  | { ok: true; resident: VerifiedResidentSnapshot }
  | { ok: false; failure: SessionFailure };

/** Options for admitting a physical generation attempt. */
export type BeforeAttemptOptions = {
  /** Optional caller cancellation signal for the readiness check. */
  signal?: AbortSignal;
  /** Explicit stream reservation token owned by one physical stream. */
  reservationToken?: SessionReservationToken;
};

/** Options for mandatory post-chat verification and input acceptance. */
export type CompleteAttemptOptions = {
  /** Accepted verified input token count from input integrity checking. */
  verifiedInput?: number;
  /** Optional caller cancellation signal for the post-chat check. */
  signal?: AbortSignal;
  /** Explicit stream reservation token to settle instead of default slot. */
  reservationToken?: SessionReservationToken;
};

/** Point-in-time read-only view of a child session's runtime state. */
export type SessionStateSnapshot = {
  health: SessionStatusHealth;
  resident: VerifiedResidentSnapshot | undefined;
  lastVerifiedInput: number | undefined;
  isGenerating: boolean;
  isReady: boolean;
  isDisposed: boolean;
  failure: SessionFailure | undefined;
};

/** Process-scoped owner holding current session identity and first latch. */
export type SessionOwner = {
  /** Returns true when `identity` is the currently active session. */
  isCurrent: (identity: object) => boolean;
  /** Returns the currently active session identity, if any. */
  getCurrent: () => object | undefined;
  /** Returns the first latched child failure, if any. */
  getFailure: () => SessionFailure | undefined;
  /** Latches the first failure once without overwriting an earlier fault. */
  latchFailure: (failure: Readonly<SessionFailure>) => {
    latchedNow: boolean;
    failure: SessionFailure;
  };
  /** Claims ownership for a new session, silently cleaning up any prior. */
  claim: (
    options: Readonly<{ identity: object; onSuperseded: () => void }>,
  ) => void;
  /** Releases ownership only when `identity` is still current. */
  release: (identity: object) => boolean;
};

/** Dependencies and callbacks for creating a child Magpie session. */
export type CreateSessionOptions = {
  /** Process-scoped owner holding current session identity and first latch. */
  owner: SessionOwner;
  /** Child-only readiness checker (never invokes `launch`). */
  check: SessionCheck;
  /** Optional wall-clock and timer provider (defaults to global timers). */
  clock?: Readonly<SessionClock>;
  /** Footer status publisher (`undefined` removes the outgoing footer). */
  publish: (status: string | undefined) => void;
  /** Optional callback invoked once when the first failure latches. */
  onFailure?: (failure: Readonly<SessionFailure>) => void;
  /** Optional cleanup hook invoked once on disposal or replacement. */
  onDispose?: () => Promise<void> | void;
};

/** Dependencies for binding `ensureReady` to a child session. */
export type CreateReadinessCheckOptions = {
  ollama: Readonly<ReadinessOllamaAdapter>;
  now: () => number;
  onWarning?: (message: string) => void;
};

/** Serialized lease coordinator and lifetime owner for one child session. */
export type ChildSession = {
  /** Fresh object identity distinguishing this session in its process. */
  readonly identity: object;
  /** Session abort signal cancelled on failure, disposal, or replacement. */
  readonly signal: AbortSignal;
  /** Returns true when this session still owns the process slot. */
  isCurrent: () => boolean;
  /** Returns true when current, verified ready, and not latched. */
  isReady: () => boolean;
  /** Returns true when generation must be blocked. */
  isBlocked: () => boolean;
  /** Returns the latched failure from the owner, if any. */
  getFailure: () => SessionFailure | undefined;
  /** Returns a point-in-time snapshot of the session's runtime state. */
  getSnapshot: () => SessionStateSnapshot;
  /** Formats the session's current status line. */
  getStatus: () => string;
  /** Runs child-only `start` verification after model selection. */
  start: (signal?: AbortSignal) => Promise<SessionCheckOutcome>;
  /** Synchronously reserves generation and cancels any idle timer. */
  reserveAttempt: () => boolean;
  /** Reserves generation, awaits prior work, and runs `request` check. */
  beforeAttempt: (
    signalOrOptions?: AbortSignal | Readonly<BeforeAttemptOptions>,
  ) => Promise<SessionCheckOutcome>;
  /** Runs mandatory post-chat check/renewal and accepts verified input. */
  complete: (
    options?: Readonly<CompleteAttemptOptions>,
  ) => Promise<SessionCheckOutcome>;
  /** Releases an aborted or failed generation reservation. */
  cancelAttempt: (reservationToken?: SessionReservationToken) => void;
  /** Synchronously latches a failure if this session is still current. */
  fail: (failure: Readonly<SessionFailure>) => SessionFailure | undefined;
  /** Tears down ownership, timers, pending checks, and outgoing footer. */
  dispose: () => Promise<void>;
};

/** Marker identifying an in-flight `complete()` call for one stream token. */
export type CompletingCall = {
  token: SessionReservationToken | undefined;
};

/** Parked completion caller waiting for a deferred renewing `complete`. */
export type RenewalWaiter = {
  verifiedInput: number | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  detachAbort: () => void;
  resolve: (outcome: SessionCheckOutcome) => void;
  reject: (reason?: unknown) => void;
};

/** Outcome of one serialized readiness phase check before caller racing. */
export type PhaseCheckResolution =
  | { kind: "outcome"; outcome: SessionCheckOutcome }
  | { kind: "deferred"; waiterPromise: Promise<SessionCheckOutcome> };

/** Mutable internal coordinator state owned by one child session instance. */
export type SessionRuntime = {
  identity: object;
  owner: SessionOwner;
  check: SessionCheck;
  clock: Readonly<SessionClock>;
  publish: (status: string | undefined) => void;
  onFailure: ((failure: Readonly<SessionFailure>) => void) | undefined;
  onDispose: (() => Promise<void> | void) | undefined;
  controller: AbortController;
  tail: Promise<void>;
  idleTimer: SessionTimerHandle | undefined;
  lastResident: VerifiedResidentSnapshot | undefined;
  pendingLongerLeaseBaseline: VerifiedResidentSnapshot | undefined;
  lastVerifiedInput: number | undefined;
  logicalHoldToken: SessionReservationToken | undefined;
  defaultGenerationToken: SessionReservationToken | undefined;
  activeReservations: Set<SessionReservationToken>;
  needsDeferredComplete: boolean;
  pendingRenewalWaiters: Set<RenewalWaiter>;
  pendingCompletes: Set<CompletingCall>;
  pendingAttempts: Set<SessionReservationToken>;
  isReadyState: boolean;
  isDisposed: boolean;
  activeWaiters: number;
  pendingOperations: number;
  disposePromise: Promise<void> | undefined;
};

/** Options for enqueueing one caller-driven phase check on the tail. */
export type SerializedOperationOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  getAllowRenew?: () => boolean;
  onEarlyAbort: () => void;
  onSuccess: (
    resident: VerifiedResidentSnapshot,
    allowRenew: boolean,
    combinedSignal: AbortSignal,
    stopRacing: () => void,
  ) => Promise<PhaseCheckResolution> | PhaseCheckResolution | void;
  onFinally: () => void;
};

/** Options for executing one queued phase check with abort racing control. */
export type ExecutePhaseCheckOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  getAllowRenew?: () => boolean;
  stopRacing: () => void;
  onSuccess: (
    resident: VerifiedResidentSnapshot,
    allowRenew: boolean,
    combinedSignal: AbortSignal,
    stopRacing: () => void,
  ) => Promise<PhaseCheckResolution> | PhaseCheckResolution | void;
};

/** Options for classifying a rejected `runtime.check` promise. */
export type CheckRejectionOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  error: unknown;
};

/** Options for settling an aborted caller promise cleanly. */
export type AbortedOutcomeOptions = {
  runtime: Readonly<SessionRuntime>;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  onEarlyAbort: () => void;
};

/** Options for racing a queued check against a combined abort signal. */
export type RaceWithSignalOptions = AbortedOutcomeOptions & {
  queuedPromise: Promise<PhaseCheckResolution>;
};

/** Options for settling Promise callbacks when an abort signal fires. */
export type AbortResolutionOptions = AbortedOutcomeOptions & {
  resolve: (outcome: SessionCheckOutcome) => void;
  reject: (reason?: unknown) => void;
};

/** Inputs for committing verified resident state and releasing a stream. */
export type ApplyCompletedAttemptOptions = {
  runtime: SessionRuntime;
  resident: VerifiedResidentSnapshot;
  verifiedInput: number | undefined;
  completingToken: object | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  allowRenew: boolean;
};

/** Result of non-throwing pre-entry ownership, abort, and latch checks. */
export type PreGateResult =
  | { kind: "ok" }
  | { kind: "latched"; failure: SessionFailure }
  | { kind: "rejected"; error: Error };

/** Options for enqueueing a serialized `"request"` readiness check. */
export type EnqueueBeforeAttemptOptions = {
  runtime: SessionRuntime;
  signal: AbortSignal | undefined;
  attemptToken: SessionReservationToken;
  isExplicitToken: boolean;
};

/** Options for parking a completing stream until siblings drain. */
export type ParkRenewalWaiterOptions = {
  runtime: SessionRuntime;
  callerSignal: AbortSignal | undefined;
  verifiedInput: number | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
};

/** Options for settling completion when renewal is deferred or immediate. */
export type CompleteWithDeferredRenewalOptions = {
  runtime: SessionRuntime;
  resident: VerifiedResidentSnapshot;
  verifiedInput: number | undefined;
  completingToken: SessionReservationToken | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  stopRacing: () => void;
};

/** Options for enqueueing a serialized `"complete"` readiness check. */
export type EnqueueCompleteOptions = {
  runtime: SessionRuntime;
  callerSignal: AbortSignal | undefined;
  completingToken: SessionReservationToken | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  verifiedInput: number | undefined;
};

/** Options for releasing a pending completion reservation on early abort. */
export type AbortPendingCompleteOptions = {
  runtime: SessionRuntime;
  completingToken: SessionReservationToken | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  clearCall: () => void;
};
