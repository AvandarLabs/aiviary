import type { AssertBirdSessionOptions } from "@avandar/aiviary-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import type {
  ChatTransportCleanup,
  TurnCorrelator,
} from "../chatTransport/chatTransport.ts";
import type {
  InputAccounting,
  InputIntegrityResult,
} from "../inputIntegrity/inputIntegrity.ts";
import type {
  CreateDeadlineSignal,
  OllamaDeadlines,
  OllamaFetcher,
} from "../ollama/ollama.ts";
import type {
  ChildSession,
  SessionCheck,
  SessionCheckOutcome,
  SessionClock,
  SessionOwner,
} from "../session/session.ts";
import type {
  SESSION_MANAGER_GATE_SYMBOL,
  SESSION_MANAGER_PROTO_METHODS,
  SESSION_MANAGER_STATIC_METHODS,
} from "./bindSession.constants.ts";

/** Options for retaining a closed process admission gate on bind failure. */
export type RetainAdmissionGateOptions = {
  owner: SessionOwner;
  reportError?: ReportRuntimeError;
  onOneShotFailure?: () => void;
  lastMode?: ExtensionContext["mode"];
  cause?: unknown;
};

/** Error reporter invoked once on the first latched runtime failure. */
export type ReportRuntimeError = (
  options: Readonly<{ command: string; message: string; fix: string }>,
) => void;

/** Session-confinement validator matching `@avandar/aiviary-core`. */
export type AssertSessionFn = (
  options: Readonly<AssertBirdSessionOptions>,
) => Promise<void>;

/** Dependencies for binding Magpie's child lock, lease, and transport. */
export type BindSessionOptions = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  check?: SessionCheck;
  accounting?: InputAccounting;
  clock?: Readonly<SessionClock>;
  now?: () => number;
  fetcher?: typeof fetch | OllamaFetcher;
  createDispatcher?: () => Dispatcher;
  deadlines?: Readonly<Partial<OllamaDeadlines>>;
  createDeadlineSignal?: CreateDeadlineSignal;
  assertSession?: AssertSessionFn;
  getPackageDir?: () => string | undefined;
  reportError?: ReportRuntimeError;
  reportWarning?: (message: string) => void;
  onOneShotFailure?: () => void;
};

/** Handle returned by `bindSession` for inspection and clean teardown. */
export type BoundExtensionHandle = {
  session: ChildSession;
  accounting: InputAccounting;
  dispose: () => Promise<void>;
};

/** Unlatched terminal outcome tracked across retries and settlement. */
export type OrdinaryTerminalOutcome = "transport-error" | "aborted";

/** Unverified or suspect-truncated input integrity reconciliation verdict. */
export type FailedIntegrityVerdict = Exclude<
  InputIntegrityResult,
  { kind: "verified" }
>;

/** Inputs for building a sanitized input integrity runtime failure. */
export type BuildIntegrityFailureOptions = {
  verdict: Readonly<FailedIntegrityVerdict>;
  activeWindow: number | undefined;
};

/** Keys of gated static methods on pi's `SessionManager` constructor. */
export type SessionManagerStaticKey =
  (typeof SESSION_MANAGER_STATIC_METHODS)[number];

/** Keys of gated prototype methods on pi's `SessionManager` instances. */
export type SessionManagerProtoKey =
  (typeof SESSION_MANAGER_PROTO_METHODS)[number];

/** Untyped method signature stored when wrapping `SessionManager` methods. */
export type AnyMethod = (...args: unknown[]) => unknown;

/** Mutable gate state attached to `SessionManager.constructor`. */
export type SessionManagerGateRecord = {
  owner: SessionOwner;
  activeToken: object;
  onBlocked: () => Error;
  pendingInMemoryForkTarget: unknown;
  isInMemoryForkActive: boolean;
  originals: Partial<Record<SessionManagerStaticKey, AnyMethod>>;
  protoOriginals: Partial<Record<SessionManagerProtoKey, AnyMethod>>;
};

/** Runtime-inspected `SessionManager` constructor carrying Magpie's gate. */
export type SessionManagerConstructor = Partial<
  Record<SessionManagerStaticKey, AnyMethod>
> & {
  prototype?: Partial<Record<SessionManagerProtoKey, AnyMethod>>;
  [SESSION_MANAGER_GATE_SYMBOL]?: SessionManagerGateRecord;
};

/** Outcome of post-chat `session.complete()` classified against run aborts. */
export type CompleteVerificationResult =
  | { kind: "outcome"; outcome: SessionCheckOutcome }
  | { kind: "aborted-by-run" }
  | { kind: "aborted-other" };

/** Mutable internal state owned by one bound Magpie extension instance. */
export type BoundRuntime = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
  assertSession: AssertSessionFn;
  getPackageDir: () => string | undefined;
  reportError: ReportRuntimeError;
  onOneShotFailure: (() => void) | undefined;
  session: ChildSession;
  correlator: TurnCorrelator;
  currentCtx: ExtensionContext | undefined;
  lastMode: ExtensionContext["mode"] | undefined;
  disposeMode: "quit" | "replacement" | undefined;
  isRestoring: boolean;
  isAgentRunActive: boolean;
  activeRunSignal: AbortSignal | undefined;
  lastOrdinaryOutcome: OrdinaryTerminalOutcome | undefined;
  hasTerminalLengthStop: boolean;
  restoreTransport: ChatTransportCleanup;
  restoreSessionGate: ChatTransportCleanup;
  guardedSessionCtor: SessionManagerConstructor | undefined;
  unsubscribes: Array<() => void>;
  closeDispatcherPromise: Promise<void> | undefined;
};

/** Narrow assistant message type received by pi's `message_end` hook. */
export type AssistantRoleMessage = Extract<
  MessageEndEvent["message"],
  { role: "assistant" }
>;

/** Inputs for initializing a mutable `BoundRuntime` record. */
export type CreateBoundRuntimeOptions = {
  options: Readonly<BindSessionOptions>;
  session: ChildSession;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
};

/** Inputs for latching a model-lock failure and aborting the active context. */
export type LatchModelLockFailureOptions = {
  runtime: BoundRuntime;
  ctx: ExtensionContext;
  code: string;
  message?: string;
};

/** Inputs for creating a claimed `ChildSession` wired to late refs. */
export type CreateClaimedSessionOptions = {
  owner: SessionOwner;
  clock: Readonly<SessionClock> | undefined;
  getCheck: () => SessionCheck | undefined;
  getRuntime: () => BoundRuntime | undefined;
};

/** Inputs for constructing a detached process admission-gate blocker. */
export type CreateDetachedBlockerOptions = {
  owner: SessionOwner;
  reportError: ReportRuntimeError;
  onOneShotFailure: (() => void) | undefined;
  getLastMode: () => ExtensionContext["mode"] | undefined;
  cause?: unknown;
};

/** Late-initialized bindings referenced by session lifecycle callbacks. */
export type BindLateRefs = {
  check: SessionCheck | undefined;
  runtime: BoundRuntime | undefined;
};

/** Inputs for wiring a newly claimed session, transport, and pi hooks. */
export type WireBoundRuntimeOptions = {
  options: Readonly<BindSessionOptions>;
  session: ChildSession;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
  lateRefs: BindLateRefs;
};

/** Inputs for running a guarded `SessionManager.prototype` call. */
export type InvokeGuardedProtoMethodOptions = {
  record: SessionManagerGateRecord;
  methodKey: SessionManagerProtoKey;
  original: AnyMethod;
  receiver: unknown;
  args: readonly unknown[];
};

/** Inputs for updating or installing a `SessionManager` gate record. */
export type UpsertSessionManagerGateOptions = {
  ctor: SessionManagerConstructor;
  owner: SessionOwner;
  activeToken: object;
  onBlocked: () => Error;
};

/** Inputs for finalizing a verified assistant turn after `complete()`. */
export type FinalizeAssistantOutcomeOptions = {
  runtime: BoundRuntime;
  message: Readonly<AssistantRoleMessage>;
  ctx: ExtensionContext;
  completion: Readonly<CompleteVerificationResult>;
  runSignal: AbortSignal | undefined;
};

/** Inputs for rolling back partial setup while keeping the admission gate. */
export type RollbackPartialBindOptions = {
  bindOptions: Readonly<BindSessionOptions>;
  session: ChildSession | undefined;
  dispatcher: Dispatcher | undefined;
  runtime: BoundRuntime | undefined;
  cause: unknown;
};
