import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../../__tests__/observations.ts";
import type { OllamaFetcher } from "../../ollama/ollama.ts";
import { READINESS_THRESHOLDS } from "../../readiness/readiness.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../../readiness/readiness.ts";
import type { SessionClock, SessionTimerHandle } from "../session.ts";

/** One gibibyte in bytes for session status and memory tests. */
export const GIB = 2 ** 30;

/** Renewed resident size (22.5 GiB) for status-update assertions. */
export const RENEWED_SIZE_BYTES = Math.round(22.5 * GIB);

/** Ollama Go zero-time ISO string representing an indefinite lease. */
export const INDEFINITE_EXPIRES_AT_ISO = "0001-01-01T00:00:00Z";

/** Externally controllable deferred promise for deterministic tests. */
export type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

/** Recorded HTTP request sent to the fake Ollama session transport. */
export type FakeHttpRequest = {
  method: string;
  path: string;
  body: string | undefined;
};

/** Mutable state backing the fake Ollama transport in session tests. */
export type FakeOllamaServerState = {
  expiresAtMs: number;
  residentSizeBytes: number;
  foreignModels: Array<{ name: string; digest: string }>;
  failAcquire: boolean;
  failPs: boolean;
  deferAcquire: boolean;
  pendingAcquire: Deferred<Response> | undefined;
  onAcquireStarted: (() => void) | undefined;
};

function _formatExpiresAtIso(expiresAtMs: number): string {
  if (expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs) {
    return INDEFINITE_EXPIRES_AT_ISO;
  }
  return new Date(expiresAtMs).toISOString();
}

function _buildPsPayloadFromState(
  state: Readonly<FakeOllamaServerState>,
): Record<string, unknown> {
  const targetRow = createSyntheticResidentRow({
    size: state.residentSizeBytes,
    size_vram: state.residentSizeBytes,
    expires_at: _formatExpiresAtIso(state.expiresAtMs),
  });
  const foreignRows = state.foreignModels.map((foreign) => {
    return createSyntheticForeignResidentRow({
      name: foreign.name,
      digest: foreign.digest,
      expiresAtMs: Date.now() + 600_000,
    });
  });
  return createSyntheticPsPayload([targetRow, ...foreignRows]);
}

function _onFakeGenerate(state: FakeOllamaServerState): Promise<Response> {
  if (state.failAcquire) {
    return Promise.resolve(
      createJsonResponse({ payload: { error: "load failed" }, status: 500 }),
    );
  }
  if (state.deferAcquire) {
    const deferred = createDeferred<Response>();
    state.pendingAcquire = deferred;
    state.onAcquireStarted?.();
    return deferred.promise;
  }
  state.expiresAtMs = Date.now() + 600_000;
  return Promise.resolve(
    createJsonResponse({
      payload: createSyntheticAcquirePayload({
        created_at: new Date(Date.now()).toISOString(),
      }),
    }),
  );
}

/** No-op callback for silent test observers and custom clocks. */
export function noop(): void {}

/** Returns the count of `POST /api/generate` requests recorded so far. */
export function countGenerateRequests(
  requests: readonly FakeHttpRequest[],
): number {
  return requests.filter((entry) => {
    return entry.path === "/api/generate";
  }).length;
}

/** Creates an externally controllable deferred promise for tests. */
export function createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Flushes queued microtasks deterministically under fake timers. */
export async function flushMicrotasks(turns = 12): Promise<void> {
  await Array.from({ length: turns }).reduce<Promise<void>>(async (chain) => {
    await chain;
    await Promise.resolve();
  }, Promise.resolve());
}

/** Builds a valid verified resident snapshot for isolated session tests. */
export function createVerifiedSnapshot(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): VerifiedResidentSnapshot {
  const checkedAtMs = overrides.checkedAtMs ?? FIXED_NOW_MS;
  const expiresAtMs = overrides.expiresAtMs ?? checkedAtMs + 600_000;
  const isIndefiniteLease =
    overrides.isIndefiniteLease ??
    expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs;
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    installedBytes: OBSERVED_INSTALLED_SIZE,
    size: SYNTHETIC_LOADED_SIZE,
    sizeVram: SYNTHETIC_LOADED_SIZE,
    contextLength: OBSERVED_CONTEXT_LENGTH,
    expiresAtMs,
    isIndefiniteLease,
    remainingMs: isIndefiniteLease ? undefined : expiresAtMs - checkedAtMs,
    checkedAtMs,
    foreignCount: 0,
    foreignIdentities: [],
    acquired: false,
    hasLongerLease: false,
    needsRenewal: false,
    warnings: [],
    runner: "mlx",
    ...overrides,
  };
}

/** Builds a healthy `ReadinessResult` for isolated session tests. */
export function healthyResult(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): ReadinessResult {
  return { ok: true, value: createVerifiedSnapshot(overrides) };
}

/** Builds a readiness failure result for isolated session tests. */
export function failureResult(
  overrides: Readonly<{
    code?:
      | "ollama-error"
      | "absent-during-session"
      | "expired-lease"
      | "unsafe-mixed-renewal";
    message?: string;
    fix?: string;
  }> = {},
): ReadinessResult {
  return {
    ok: false,
    code: overrides.code ?? "expired-lease",
    failure: {
      available: false,
      message: overrides.message ?? "Resident lease expired.",
      fix: overrides.fix ?? "Check `ollama ps`, then relaunch Magpie.",
    },
  };
}

/** Creates a JSON HTTP `Response` for fake Ollama transport tests. */
export function createJsonResponse(
  options: Readonly<{ payload: unknown; status?: number }>,
): Response {
  return new Response(JSON.stringify(options.payload), {
    status: options.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

/** Creates a fake Ollama fetcher wired to fake-clock `Date.now`. */
export function createFakeOllamaTransport(
  initialState: Readonly<Partial<FakeOllamaServerState>> = {},
): {
  fetcher: OllamaFetcher;
  requests: FakeHttpRequest[];
  state: FakeOllamaServerState;
} {
  const requests: FakeHttpRequest[] = [];
  const state: FakeOllamaServerState = {
    expiresAtMs: Date.now() + 600_000,
    residentSizeBytes: SYNTHETIC_LOADED_SIZE,
    foreignModels: [],
    failAcquire: false,
    failPs: false,
    deferAcquire: false,
    pendingAcquire: undefined,
    onAcquireStarted: undefined,
    ...initialState,
  };
  const fetcher: OllamaFetcher = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({ method, path: url.pathname, body });
    if (url.pathname === "/api/tags") {
      return createJsonResponse({ payload: createObservedTagsPayload() });
    }
    if (url.pathname === "/api/show") {
      return createJsonResponse({ payload: createObservedShowPayload() });
    }
    if (url.pathname === "/api/ps") {
      return state.failPs
        ? createJsonResponse({ payload: { error: "ps failed" }, status: 500 })
        : createJsonResponse({ payload: _buildPsPayloadFromState(state) });
    }
    if (url.pathname === "/api/generate") {
      return await _onFakeGenerate(state);
    }
    throw new Error(`Unexpected fake Ollama path: ${url.pathname}`);
  };
  return { fetcher, requests, state };
}

/** Creates a spy clock tracking `.unref()` calls via global timers. */
export function createSpyClock(): {
  clock: SessionClock;
  unrefCount: () => number;
  delays: number[];
} {
  let unrefCalls = 0;
  const delays: number[] = [];
  const clock: SessionClock = {
    setTimeout: (callback, delayMs) => {
      delays.push(delayMs);
      const rawHandle = globalThis.setTimeout(callback, delayMs);
      const wrapped: SessionTimerHandle & {
        raw: ReturnType<typeof setTimeout>;
      } = {
        raw: rawHandle,
        unref: () => {
          unrefCalls += 1;
          rawHandle.unref?.();
        },
      };
      return wrapped;
    },
    clearTimeout: (handle) => {
      const wrapped = handle as SessionTimerHandle & {
        raw?: ReturnType<typeof setTimeout>;
      };
      globalThis.clearTimeout(
        wrapped.raw ?? (handle as ReturnType<typeof setTimeout>),
      );
    },
  };
  return {
    clock,
    unrefCount: () => {
      return unrefCalls;
    },
    delays,
  };
}

/** Wraps a deferred promise so `signal` rejects it immediately when aborted. */
export function awaitDeferredWithAbort(
  options: Readonly<{
    deferred: Readonly<Deferred<ReadinessResult>>;
    signal: AbortSignal;
  }>,
): Promise<ReadinessResult> {
  return new Promise<ReadinessResult>((resolve, reject) => {
    const onAbort = (): void => {
      reject(options.signal.reason);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    options.deferred.promise.then(
      (result) => {
        options.signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        options.signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
