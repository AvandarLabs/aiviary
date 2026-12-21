import { Agent, Dispatcher1Wrapper } from "undici";
import type { Dispatcher } from "undici";
import {
  decodeAcquirePayload,
  decodeConfigurationPayload,
  decodeInstalledPayload,
  decodeResidentsPayload,
} from "./metadata.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
} from "./metadata.ts";
import type {
  CreateDeadlineSignal,
  CreateOllamaOptions,
  DeadlineSignalHandle,
  OllamaClient,
  OllamaDeadlines,
  OllamaFetcher,
  OllamaOperationKey,
  OllamaRequestContext,
  OllamaRequestInit,
} from "./ollama.types.ts";
import { createDefaultDeadlineSignal } from "./ollamaBodyHelpers.ts";
import { requestOllamaOperation } from "./requestOllamaOperation.ts";

export type {
  AcquireObservation,
  ConfigurationObservation,
  CreateDeadlineSignal,
  CreateOllamaOptions,
  DeadlineSignalHandle,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaClient,
  OllamaDeadlines,
  OllamaFailure,
  OllamaFetcher,
  OllamaRequestInit,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
};

/** Default per-operation deadlines in milliseconds. */
export const OLLAMA_DEADLINES = Object.freeze({
  tagsMs: 3000,
  showMs: 3000,
  psMs: 3000,
  generateMs: 60000,
} as const);

/** Default maximum allowed response body size in bytes (16 MiB). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Builds deadlines with safe defaults for any omitted operation timeout. */
function _buildDeadlines(
  overrides: Readonly<Partial<OllamaDeadlines>> | undefined,
): OllamaDeadlines {
  return {
    tagsMs: overrides?.tagsMs ?? OLLAMA_DEADLINES.tagsMs,
    showMs: overrides?.showMs ?? OLLAMA_DEADLINES.showMs,
    psMs: overrides?.psMs ?? OLLAMA_DEADLINES.psMs,
    generateMs: overrides?.generateMs ?? OLLAMA_DEADLINES.generateMs,
  };
}

/** Selects a positive safe byte limit, defaulting to `MAX_RESPONSE_BYTES`. */
function _selectMaxResponseBytes(value: number | undefined): number {
  if (value === undefined) {
    return MAX_RESPONSE_BYTES;
  }
  return Number.isSafeInteger(value) && value > 0 ? value : MAX_RESPONSE_BYTES;
}

/** Adapts `globalThis.fetch` or an injected fetcher to `OllamaFetcher`. */
function _adaptFetcher(
  fetcher: typeof fetch | OllamaFetcher | undefined,
): OllamaFetcher {
  const target = fetcher ?? globalThis.fetch;
  return (input, init) => {
    return target(input, init as RequestInit);
  };
}

/** Binds one fixed Ollama operation key and decoder to a request context. */
function _bindOperation<TValue>(
  options: Readonly<{
    operationKey: OllamaOperationKey;
    context: Readonly<OllamaRequestContext>;
    decode: (payload: unknown) => OllamaResult<TValue>;
  }>,
): (signal?: AbortSignal) => Promise<OllamaResult<TValue>> {
  return (signal) => {
    return requestOllamaOperation({
      operationKey: options.operationKey,
      signal,
      context: options.context,
      decode: options.decode,
    });
  };
}

/**
 * Creates a direct Undici dispatcher without proxy discovery or process-global
 * dispatcher changes, compatible with Node 24's fetch and Undici v8's fetch.
 */
export function createDirectDispatcher(): Dispatcher {
  return new Dispatcher1Wrapper(new Agent());
}

/**
 * Creates Magpie's bounded direct loopback Ollama observation adapter using an
 * explicit direct dispatcher, denied redirects, bounded body reads, and Zod
 * validation across all four control endpoints.
 */
export function createOllama(
  options: Readonly<CreateOllamaOptions> = {},
): OllamaClient {
  const ownsDispatcher = options.dispatcher === undefined;
  const dispatcher = options.dispatcher ?? createDirectDispatcher();
  const context = {
    fetcher: _adaptFetcher(options.fetcher),
    dispatcher,
    deadlines: _buildDeadlines(options.deadlines),
    createDeadlineSignal:
      options.createDeadlineSignal ?? createDefaultDeadlineSignal,
    maxResponseBytes: _selectMaxResponseBytes(options.maxResponseBytes),
  };
  let closePromise: Promise<void> | undefined;

  return {
    installed: _bindOperation({
      operationKey: "tags",
      context,
      decode: decodeInstalledPayload,
    }),
    configuration: _bindOperation({
      operationKey: "show",
      context,
      decode: decodeConfigurationPayload,
    }),
    residents: _bindOperation({
      operationKey: "ps",
      context,
      decode: decodeResidentsPayload,
    }),
    acquire: _bindOperation({
      operationKey: "generate",
      context,
      decode: decodeAcquirePayload,
    }),
    close: () => {
      if (!ownsDispatcher) {
        return Promise.resolve();
      }
      closePromise ??= dispatcher.close();
      return closePromise;
    },
  };
}
