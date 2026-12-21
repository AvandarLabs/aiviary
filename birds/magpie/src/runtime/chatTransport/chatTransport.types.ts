import type { Dispatcher } from "undici";
import type { InputAccounting } from "../inputIntegrity/inputIntegrity.ts";
import type {
  ChildSession,
  CompleteAttemptOptions,
  SessionCheckOutcome,
  SessionFailure,
  SessionStateSnapshot,
} from "../session/session.ts";

/** Result returned by `checkModel` to confirm or reject the active lock. */
export type ChatModelCheckResult =
  | boolean
  | Readonly<{
      ok: boolean;
      baseUrl?: string;
      reason?: string;
    }>;

/** Narrow child-session contract consumed by `installChatTransport`. */
export type ChatTransportSession = Pick<
  ChildSession,
  | "signal"
  | "isCurrent"
  | "getFailure"
  | "beforeAttempt"
  | "complete"
  | "cancelAttempt"
  | "fail"
> & {
  getSnapshot: () => Pick<SessionStateSnapshot, "isGenerating">;
};

/** Narrow accounting contract consumed by `installChatTransport`. */
export type ChatTransportAccounting = Pick<InputAccounting, "begin">;

/** Options controlling whether `dispose` leaves a detached admission gate. */
export type ChatTransportDisposeOptions = {
  /** Keep a fail-closed admission gate on `globalThis.fetch` for reload. */
  keepGate?: boolean;
};

/** Idempotent cleanup callback returned by `installChatTransport`. */
export type ChatTransportCleanup = (
  options?: Readonly<ChatTransportDisposeOptions>,
) => void;

/** Inputs describing a physical provider request for turn correlation. */
export type CorrelateAttemptInput = {
  /** Stripped internal correlation token from `before_provider_headers`. */
  correlationToken: string | undefined;
  /** Canonical SHA-256 digest of compact `{ messages, tools }` JSON. */
  payloadHash: string;
};

/** Correlation classification for one physical provider chat request. */
export type AttemptCorrelationResult =
  | {
      kind: "primary";
      shouldRecomputeEstimate: boolean;
      onAttemptSettled: (succeeded2xx: boolean) => void;
    }
  | { kind: "auxiliary" }
  | { kind: "reject-ambiguous"; message: string };

/** Single production turn correlator tracking prepared and physical turns. */
export type TurnCorrelator = {
  /** Records the private header nonce issued by `before_provider_headers`. */
  recordHeaderToken: (token: string) => void;
  /** Records a standalone auxiliary nonce outside pending primary tracking. */
  recordAuxiliaryHeaderToken: (token: string) => void;
  /** Begins tracking one prepared primary turn from its hook payload. */
  beginPreparedTurn: (
    payload: Readonly<{
      messages: readonly unknown[];
      tools?: readonly unknown[];
    }>,
  ) => void;
  /** Classifies a physical fetch as primary, auxiliary, or ambiguous. */
  correlate: (
    input: Readonly<CorrelateAttemptInput>,
  ) => AttemptCorrelationResult;
  /** Returns true only after a correlated physical primary got HTTP 2xx. */
  hasConfirmedPrimaryResponse: () => boolean;
  /** Returns true while a primary turn has been prepared and not cleared. */
  isPrepared: () => boolean;
  /** Returns true when `correlationToken` matches the active prepared turn. */
  matchesPreparedTurn: (correlationToken: string | undefined) => boolean;
  /** Returns an ambiguity message if prepared turn ownership is ambiguous. */
  getPreparedAmbiguity: () => string | undefined;
  /** Retires unused pending nonces to auxiliary scope (e.g. after summary). */
  clearPendingHeader: () => void;
  /** Clears prepared turn state and retires any unused pending nonces. */
  clear: () => void;
};

/** Dependencies for installing Magpie's guarded provider chat transport. */
export type InstallChatTransportOptions = {
  /** Active child session coordinator gating physical provider sends. */
  session: Readonly<ChatTransportSession>;
  /** Per-request input integrity tracker aligned per attempt. */
  accounting: Readonly<ChatTransportAccounting>;
  /** Private direct Undici dispatcher bypassing environment proxies. */
  dispatcher: Dispatcher;
  /** Verifies the locked model and provider endpoint before each send. */
  checkModel: () => ChatModelCheckResult;
  /** Optional per-request correlator distinguishing primary and auxiliary. */
  correlateAttempt?: (
    input: Readonly<CorrelateAttemptInput>,
  ) => AttemptCorrelationResult;
  /** Optional accessor returning the prepared run signal for a token. */
  getPreparedRunSignal?: (correlationToken?: string) => AbortSignal | undefined;
  /** Optional callback invoked when a retained detached gate blocks a send. */
  onGateBlocked?: () => Error;
};

/** Re-exported session types referenced by transport callers and tests. */
export type { CompleteAttemptOptions, SessionCheckOutcome, SessionFailure };
