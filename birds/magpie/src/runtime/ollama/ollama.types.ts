import type { Dispatcher } from "undici";
import type {
  AcquireObservation,
  ConfigurationObservation,
  InstalledObservation,
  OllamaResult,
  ResidentsObservation,
} from "./ollamaMetadata.types.ts";

/** Deadline configuration in milliseconds for each Ollama control request. */
export type OllamaDeadlines = {
  tagsMs: number;
  showMs: number;
  psMs: number;
  generateMs: number;
};

/** Disposable deadline signal handle for bounding an Ollama HTTP request. */
export type DeadlineSignalHandle = {
  signal: AbortSignal;
  cleanup: () => void;
};

/** Factory creating a deadline signal for a timeout in milliseconds. */
export type CreateDeadlineSignal = (timeoutMs: number) => DeadlineSignalHandle;

/** Fetch request options carrying an explicit direct Undici dispatcher. */
export type OllamaRequestInit = Omit<RequestInit, "dispatcher"> & {
  dispatcher?: Dispatcher;
};

/** Fetch function signature accepted by `createOllama`. */
export type OllamaFetcher = (
  input: string | URL | Request,
  init?: OllamaRequestInit,
) => Promise<Response>;

/** Options for constructing a bounded direct Ollama adapter. */
export type CreateOllamaOptions = {
  /** Fetch implementation; defaults to `globalThis.fetch`. */
  fetcher?: typeof fetch | OllamaFetcher;
  /**
   * Direct dispatcher attached to every request. When omitted, `createOllama`
   * creates a private direct dispatcher closed by `ollama.close()`.
   */
  dispatcher?: Dispatcher;
  /** Optional per-operation deadline overrides (primarily for testing). */
  deadlines?: Readonly<Partial<OllamaDeadlines>>;
  /** Optional deadline factory (primarily for deterministic timeout tests). */
  createDeadlineSignal?: CreateDeadlineSignal;
  /** Optional response body byte limit override (defaults to 16 MiB). */
  maxResponseBytes?: number;
};

/** Bounded direct loopback adapter for Magpie's four Ollama endpoints. */
export type OllamaClient = {
  /** Inspects `GET /api/tags` and returns validated installed bytes. */
  installed: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<InstalledObservation>>;
  /** Inspects `POST /api/show` and verifies Magpie's prescribed build. */
  configuration: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<ConfigurationObservation>>;
  /** Inspects `GET /api/ps` and returns the target and foreign inventory. */
  residents: (
    signal?: AbortSignal,
  ) => Promise<OllamaResult<ResidentsObservation>>;
  /** Sends the finite `POST /api/generate` load and validates completion. */
  acquire: (signal?: AbortSignal) => Promise<OllamaResult<AcquireObservation>>;
  /** Closes the private direct dispatcher when owned by this adapter. */
  close: () => Promise<void>;
};

/** Literal keys for Magpie's four fixed Ollama control endpoints. */
export type OllamaOperationKey = "tags" | "show" | "ps" | "generate";

/** Fixed HTTP request definition for one Ollama control endpoint. */
export type OllamaOperationSpec = {
  method: "GET" | "POST";
  path: "/api/tags" | "/api/show" | "/api/ps" | "/api/generate";
  label: string;
  deadlineKey: keyof OllamaDeadlines;
  body?: string;
};

/** Bound transport dependencies shared across one `OllamaClient` instance. */
export type OllamaRequestContext = {
  fetcher: OllamaFetcher;
  dispatcher: Dispatcher;
  deadlines: Readonly<OllamaDeadlines>;
  createDeadlineSignal: CreateDeadlineSignal;
  maxResponseBytes: number;
};

/** Options for executing one bounded Ollama control operation. */
export type RequestOperationOptions<TValue> = {
  operationKey: OllamaOperationKey;
  signal: AbortSignal | undefined;
  context: Readonly<OllamaRequestContext>;
  decode: (payload: unknown) => OllamaResult<TValue>;
};

/** Options for classifying a transport timeout, redirect, or socket error. */
export type TransportFailureOptions = {
  label: string;
  timeoutMs: number;
  timedOut: boolean;
  cause: unknown;
};

/** Options for reading and decoding an accepted HTTP 2xx JSON response. */
export type DecodeBodyOptions<TValue> = {
  response: Response;
  label: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal: AbortSignal | undefined;
  deadlineSignal: AbortSignal;
  combinedSignal: AbortSignal;
  decode: (payload: unknown) => OllamaResult<TValue>;
};

/** Options for executing one bounded HTTP fetch and JSON validation. */
export type HttpExchangeOptions<TValue> = {
  spec: Readonly<OllamaOperationSpec>;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  deadlineSignal: AbortSignal;
  combinedSignal: AbortSignal;
  context: Readonly<OllamaRequestContext>;
  decode: (payload: unknown) => OllamaResult<TValue>;
};
