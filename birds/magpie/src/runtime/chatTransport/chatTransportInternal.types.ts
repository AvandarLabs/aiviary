import type { Dispatcher } from "undici";
import type {
  SessionFailure,
  SessionReservationToken,
} from "../session/session.ts";
import type { TRANSPORT_RECORD_SYMBOL } from "./chatTransport.constants.ts";
import type {
  AttemptCorrelationResult,
  InstallChatTransportOptions,
} from "./chatTransport.types.ts";

/** First parameter accepted by `globalThis.fetch`. */
export type FetchInput = Parameters<typeof fetch>[0];

/** Fetch `RequestInit` augmented with Undici's direct `dispatcher`. */
export type DispatcherFetchInit = RequestInit & {
  dispatcher?: Dispatcher;
};

/** Normalized structured result from `checkModel()`. */
export type NormalizedModelCheck = {
  ok: boolean;
  baseUrl: string | undefined;
  reason: string | undefined;
};

/** Metadata stored on wrapped `fetch` functions to unwrap without stacking. */
export type TransportRecord = {
  baseFetch: typeof fetch;
  markSuperseded: () => void;
};

/** `fetch` implementation tagged with an optional Magpie `TransportRecord`. */
export type TaggedFetch = typeof fetch & {
  [TRANSPORT_RECORD_SYMBOL]?: TransportRecord;
};

/** Mutable runtime state for an installed Magpie chat transport wrapper. */
export type TransportState = {
  options: Readonly<InstallChatTransportOptions>;
  baseFetch: typeof fetch;
  isDisposed: boolean;
  disposeController: AbortController;
};

/** Reservation handle tracking one independent auxiliary provider stream. */
export type AuxiliaryReservationHandle = {
  token: SessionReservationToken;
  isReserved: boolean;
  isSettled: boolean;
};

/** Static non-body `RequestInit` properties snapshotted at admission. */
export type CapturedRequestOptions = Pick<
  RequestInit,
  | "cache"
  | "credentials"
  | "integrity"
  | "keepalive"
  | "mode"
  | "referrer"
  | "referrerPolicy"
>;

/** Synchronously captured request body source read under abort control. */
export type CapturedBodySource =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "blob"; blob: Blob }
  | { kind: "cloned-request"; cloned: Request }
  | { kind: "invalid" };

/** Inputs for capturing immutable admission metadata synchronously. */
export type CaptureAdmissionHeaderOptions = {
  input: FetchInput;
  init: RequestInit | undefined;
  rawUrl: string;
  parsedUrl: URL | undefined;
  callerSignal: AbortSignal | undefined;
};

/** Immutable header, method, signal, and body source captured at admission. */
export type CapturedAdmissionHeader = {
  url: string;
  parsedUrl: URL | undefined;
  method: string;
  headers: ReadonlyArray<readonly [string, string]>;
  correlationToken: string | undefined;
  requestOptions: Readonly<CapturedRequestOptions>;
  callerSignal: AbortSignal | undefined;
  bodySource: CapturedBodySource;
};

/** Validated immutable provider chat request ready for forwarding. */
export type RequestSnapshot = {
  url: string;
  method: string;
  headers: ReadonlyArray<readonly [string, string]>;
  correlationToken: string | undefined;
  bodyBytes: Uint8Array;
  isStreamed: boolean;
  requestOptions: Readonly<CapturedRequestOptions>;
  callerSignal: AbortSignal | undefined;
};

/** Incremental O(1)-memory SSE `data: [DONE]` frame detector state. */
export type SseDoneTracker = {
  decoder: TextDecoder;
  lineBuffer: string;
  isLineOverflow: boolean;
  pendingCr: boolean;
  eventState: "empty" | "done" | "other";
  sawDone: boolean;
};

/** Validated chat payload fields needed for correlation and accounting. */
export type ParsedChatPayload = {
  messages: unknown[];
  tools: unknown[] | undefined;
  isStreamed: boolean;
};

/** Result of parsing and validating serialized chat JSON body text. */
export type PayloadValidationResult =
  | { ok: true; payload: ParsedChatPayload }
  | { ok: false; code: string; message: string };

/** Result of validating admission headers and materializing request bytes. */
export type ValidatedProviderRequest =
  | { ok: true; snapshot: RequestSnapshot; payload: ParsedChatPayload }
  | { ok: false; response: Response };

/** Outcome of reading body bytes from an admission source under signals. */
export type AcquiredBodyBytes =
  | { kind: "bytes"; bytes: Uint8Array | undefined }
  | { kind: "blocked"; response: Response };

/** Result of acquiring a session attempt reservation before forwarding. */
export type AttemptReservationResult =
  | { ok: true; reservation: AuxiliaryReservationHandle | undefined }
  | { ok: false; response: Response };

/** Inputs for latching a transport policy failure and building HTTP 403. */
export type LatchFailureOptions = {
  state: Readonly<TransportState>;
  code: string;
  message: string;
  fix: string;
};

/** Inputs for validating admission headers and body bytes. */
export type ValidateAdmissionOptions = {
  state: Readonly<TransportState>;
  admission: Readonly<CapturedAdmissionHeader>;
  precheckedModel: NormalizedModelCheck | undefined;
  preparedRunSignal: AbortSignal | undefined;
};

/** Inputs for executing a validated physical provider attempt. */
export type SendAttemptOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  isNormalTurn: boolean;
  preparedRunSignal: AbortSignal | undefined;
};

/** Inputs for wrapping or finalizing an auxiliary provider response. */
export type AuxiliaryStreamOptions = {
  state: TransportState;
  response: Response;
  reservation: AuxiliaryReservationHandle;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

/** Inputs for constructing a pass-through auxiliary `ReadableStream`. */
export type AuxiliaryPassthroughOptions = {
  state: TransportState;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  reservation: AuxiliaryReservationHandle;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
};

/** Mutable stream state for one wrapped auxiliary 2xx response body. */
export type AuxiliaryStreamRuntime = {
  state: TransportState;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  reservation: AuxiliaryReservationHandle;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  sseTracker: SseDoneTracker | undefined;
  hasCompleted: boolean;
  isSettled: boolean;
  controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  attachAbort: () => void;
  detachAbort: () => void;
};

/** Inputs for classifying a thrown provider `baseFetch` rejection. */
export type ForwardErrorOptions = {
  state: TransportState;
  error: unknown;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
};

/** Inputs for inspecting a fetched provider response before SDK delivery. */
export type PostResponseOptions = {
  state: TransportState;
  response: Response;
  isStreamed: boolean;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  reservation: AuxiliaryReservationHandle | undefined;
};

/** Inputs for acquiring a pre-attempt reservation on the session queue. */
export type AcquireAttemptOptions = {
  state: TransportState;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  isNormalTurn: boolean;
};

/** Inputs for forwarding an immutable request snapshot via `baseFetch`. */
export type ForwardSnapshotOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
};

/** Inputs for executing a correlated primary physical attempt. */
export type ExecutePrimaryAttemptOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  payload: Readonly<ParsedChatPayload>;
  correlation: Extract<AttemptCorrelationResult, { kind: "primary" }>;
  preparedRunSignal: AbortSignal | undefined;
};

/** Inputs for dispatching an admitted attempt based on correlation. */
export type ExecuteCorrelatedOptions = {
  state: TransportState;
  snapshot: Readonly<RequestSnapshot>;
  payload: Readonly<ParsedChatPayload>;
  correlation: AttemptCorrelationResult;
  preparedRunSignal: AbortSignal | undefined;
};

/** Inputs for validating admission and executing the correlated attempt. */
export type ValidateAndExecuteOptions = {
  state: TransportState;
  admission: Readonly<CapturedAdmissionHeader>;
  precheckedModel: NormalizedModelCheck | undefined;
  preparedRunSignal: AbortSignal | undefined;
};

/** Inputs for classifying a `beforeAttempt` rejection against latches. */
export type BeforeAttemptErrorOptions = {
  state: Readonly<TransportState>;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  error: unknown;
};

/** Inputs for rechecking gates immediately before forwarding a request. */
export type RecheckPreSendOptions = {
  state: TransportState;
  callerSignal: AbortSignal | undefined;
  preparedRunSignal: AbortSignal | undefined;
  reservation: AuxiliaryReservationHandle | undefined;
};

/** Inputs for constructing a `PreparedTurnRecord` inside the correlator. */
export type CreatePreparedTurnOptions = {
  headerToken: string | undefined;
  ambiguousHeaderTokens: ReadonlySet<string>;
  ambiguityMessage: string | undefined;
  payloadHash: string;
};

/** State tracked for one prepared primary turn inside the correlator. */
export type PreparedTurnRecord = {
  headerToken: string | undefined;
  ambiguousHeaderTokens: ReadonlySet<string>;
  ambiguityMessage: string | undefined;
  estimatedPayloadHash: string;
  admittedPayloadHash: string | undefined;
  inFlightPrimaryCount: number;
  hasAdmittedPrimary: boolean;
  hasCompletedPrimaryResponse: boolean;
};

/** Mutable state owned by one `TurnCorrelator` instance. */
export type TurnCorrelatorState = {
  pendingHeaderTokens: string[];
  hasPendingHeaderOverflow: boolean;
  auxiliaryHeaderTokens: Set<string>;
  preparedTurn: PreparedTurnRecord | undefined;
};

/** Mutable state for a detached fail-closed admission gate on `fetch`. */
export type DetachedGateState = {
  baseFetch: typeof fetch;
  isSuperseded: boolean;
  onBlocked: () => Error;
  getFailure: (() => SessionFailure | undefined) | undefined;
};

/** Inputs for building the idempotent cleanup callback on `fetch`. */
export type CreateTransportCleanupOptions = {
  state: TransportState;
  wrappedFetch: TaggedFetch;
  baseFetch: typeof fetch;
  onGateBlocked: (() => Error) | undefined;
};
