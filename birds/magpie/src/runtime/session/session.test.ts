import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  createAcquireObservation,
  createConfigurationObservation,
  createInstalledObservation,
  createObservedShowPayload,
  createObservedTagsPayload,
  createResidentsObservation,
  createSyntheticAcquirePayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../__tests__/observations.ts";
import { createOllama } from "../ollama/ollama.ts";
import type { OllamaFetcher } from "../ollama/ollama.ts";
import { READINESS_THRESHOLDS } from "../readiness/readiness.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import {
  SESSION_IDLE_HEARTBEAT_MS,
  createDefaultSessionClock,
  createReadinessCheck,
  createSession,
  createSessionOwner,
} from "./session.ts";
import type {
  ChildReadinessPhase,
  SessionCheckRequest,
  SessionClock,
  SessionFailure,
  SessionTimerHandle,
} from "./session.ts";
import { MAGPIE_RUNTIME_STATUS_KEY, buildStatus } from "./buildStatus.ts";

const GIB = 2 ** 30;
const RENEWED_SIZE_BYTES = Math.round(22.5 * GIB);
const INDEFINITE_EXPIRES_AT_ISO = "0001-01-01T00:00:00Z";

type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

type FakeHttpRequest = {
  method: string;
  path: string;
  body: string | undefined;
};

type FakeOllamaServerState = {
  expiresAtMs: number;
  residentSizeBytes: number;
  foreignModels: Array<{ name: string; digest: string }>;
  failAcquire: boolean;
  failPs: boolean;
  deferAcquire: boolean;
  pendingAcquire: Deferred<Response> | undefined;
  onAcquireStarted: (() => void) | undefined;
};

/** No-op callback for silent test observers and custom clocks. */
function _noop(): void {}

/** Returns the count of `POST /api/generate` requests recorded so far. */
function _countGenerateRequests(requests: readonly FakeHttpRequest[]): number {
  return requests.filter((entry) => {
    return entry.path === "/api/generate";
  }).length;
}

/** Creates an externally controllable deferred promise for tests. */
function _createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Flushes queued microtasks deterministically under fake timers. */
async function _flushMicrotasks(turns = 12): Promise<void> {
  await Array.from({ length: turns }).reduce<Promise<void>>(async (chain) => {
    await chain;
    await Promise.resolve();
  }, Promise.resolve());
}

/** Builds a valid verified resident snapshot for isolated session tests. */
function _createVerifiedSnapshot(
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
function _healthyResult(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): ReadinessResult {
  return { ok: true, value: _createVerifiedSnapshot(overrides) };
}

/** Builds a readiness failure result for isolated session tests. */
function _failureResult(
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
function _createJsonResponse(
  options: Readonly<{ payload: unknown; status?: number }>,
): Response {
  return new Response(JSON.stringify(options.payload), {
    status: options.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

/** Formats `expiresAtMs`, preserving Ollama's Go zero-time indefinite date. */
function _formatExpiresAtIso(expiresAtMs: number): string {
  if (expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs) {
    return INDEFINITE_EXPIRES_AT_ISO;
  }
  return new Date(expiresAtMs).toISOString();
}

/** Builds a `GET /api/ps` payload from mutable fake Ollama server state. */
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

/** Handles `POST /api/generate` against mutable fake Ollama server state. */
function _handleFakeGenerate(state: FakeOllamaServerState): Promise<Response> {
  if (state.failAcquire) {
    return Promise.resolve(
      _createJsonResponse({ payload: { error: "load failed" }, status: 500 }),
    );
  }
  if (state.deferAcquire) {
    const deferred = _createDeferred<Response>();
    state.pendingAcquire = deferred;
    state.onAcquireStarted?.();
    return deferred.promise;
  }
  state.expiresAtMs = Date.now() + 600_000;
  return Promise.resolve(
    _createJsonResponse({
      payload: createSyntheticAcquirePayload({
        created_at: new Date(Date.now()).toISOString(),
      }),
    }),
  );
}

/** Creates a fake Ollama fetcher wired to fake-clock `Date.now`. */
function _createFakeOllamaTransport(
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
      return _createJsonResponse({ payload: createObservedTagsPayload() });
    }
    if (url.pathname === "/api/show") {
      return _createJsonResponse({ payload: createObservedShowPayload() });
    }
    if (url.pathname === "/api/ps") {
      return state.failPs
        ? _createJsonResponse({ payload: { error: "ps failed" }, status: 500 })
        : _createJsonResponse({ payload: _buildPsPayloadFromState(state) });
    }
    if (url.pathname === "/api/generate") {
      return await _handleFakeGenerate(state);
    }
    throw new Error(`Unexpected fake Ollama path: ${url.pathname}`);
  };
  return { fetcher, requests, state };
}

/** Creates a spy clock tracking `.unref()` calls via global timers. */
function _createSpyClock(): {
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
function _awaitDeferredWithAbort(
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

describe("buildStatus", () => {
  it("formats the exact ready example with unknown input and one-decimal GiB", () => {
    expect(MAGPIE_RUNTIME_STATUS_KEY).toBe("magpie-runtime");
    expect(
      buildStatus({
        health: "ready",
        activeContextWindow: 131_072,
        loadedBytes: 22 * GIB,
      }),
    ).toBe("ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB");
  });

  it("formats verified input, fractional GiB, and unknown resident fields", () => {
    expect(
      buildStatus({
        health: "ready",
        lastVerifiedInput: 4096,
        activeContextWindow: 131_072,
        loadedBytes: OBSERVED_INSTALLED_SIZE,
      }),
    ).toBe("ready · ollama/inkling-2-mini-128k · 4096/131072 · 18.8 GiB");
    expect(buildStatus({ health: "waiting" })).toBe(
      "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(buildStatus({ health: "blocked" })).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
  });

  it("falls back to unknown placeholders for invalid or non-positive numbers", () => {
    expect(
      buildStatus({
        health: "ready",
        lastVerifiedInput: 0,
        activeContextWindow: -1,
        loadedBytes: Number.NaN,
      }),
    ).toBe("ready · ollama/inkling-2-mini-128k · ?/? · ? GiB");
  });
});

describe("createSession", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts blocked, schedules one unreferenced 2m timer, and covers full status transitions", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const phases: ChildReadinessPhase[] = [];
    const spyClock = _createSpyClock();
    const startDeferred = _createDeferred<ReadinessResult>();
    const idleDeferred = _createDeferred<ReadinessResult>();
    const requestDeferred = _createDeferred<ReadinessResult>();
    const completeDeferred = _createDeferred<ReadinessResult>();

    const session = createSession({
      owner,
      clock: spyClock.clock,
      publish: (status) => {
        published.push(status);
      },
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "start") {
          return startDeferred.promise;
        }
        if (request.phase === "idle") {
          return idleDeferred.promise;
        }
        if (request.phase === "request") {
          return requestDeferred.promise;
        }
        return completeDeferred.promise;
      },
    });

    // New session starts blocked and denies sends before startup verification.
    expect(session.isReady()).toBe(false);
    expect(session.isBlocked()).toBe(true);
    expect(session.reserveAttempt()).toBe(false);
    expect(published).toEqual([
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    ]);
    const prematureAttempt = await session.beforeAttempt();
    expect(prematureAttempt.ok).toBe(false);
    expect(phases).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // Waiting during start verification.
    const starting = session.start();
    expect(published.at(-1)).toBe(
      "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(phases).toEqual(["start"]);

    // Ready after start succeeds, with one unreferenced 120000 ms timer.
    startDeferred.resolve(_healthyResult());
    const startResult = await starting;
    expect(startResult.ok).toBe(true);
    expect(session.isReady()).toBe(true);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
    );
    expect(vi.getTimerCount()).toBe(1);
    expect(spyClock.delays).toEqual([SESSION_IDLE_HEARTBEAT_MS]);
    expect(spyClock.unrefCount()).toBe(1);

    // Renewed after 2m idle check updates loaded resident size.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(phases).toEqual(["start", "idle"]);
    idleDeferred.resolve(
      _healthyResult({
        size: RENEWED_SIZE_BYTES,
        sizeVram: RENEWED_SIZE_BYTES,
        acquired: true,
      }),
    );
    await _flushMicrotasks();
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
    );
    expect(vi.getTimerCount()).toBe(1);

    // Request check transitions waiting -> ready, then complete accepts input.
    const attempting = session.beforeAttempt();
    expect(published.at(-1)).toBe(
      "waiting · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
    );
    requestDeferred.resolve(
      _healthyResult({
        size: RENEWED_SIZE_BYTES,
        sizeVram: RENEWED_SIZE_BYTES,
      }),
    );
    await attempting;
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
    );

    const completing = session.complete({ verifiedInput: 4096 });
    // Verified input must NOT appear before acceptance finishes.
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
    );
    completeDeferred.resolve(
      _healthyResult({
        size: RENEWED_SIZE_BYTES,
        sizeVram: RENEWED_SIZE_BYTES,
      }),
    );
    await completing;
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 4096/131072 · 22.5 GiB",
    );
    expect(vi.getTimerCount()).toBe(1);

    // Dispose removes outgoing footer and cancels timer.
    await session.dispose();
    expect(published).toEqual([
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      "waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
      "waiting · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.5 GiB",
      "ready · ollama/inkling-2-mini-128k · 4096/131072 · 22.5 GiB",
      undefined,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("serializes idle renewal before generation, blocks heartbeats during long generation, and allows retry checks", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const checkLog: ChildReadinessPhase[] = [];
    const renewal = _createDeferred<ReadinessResult>();
    const healthy = _healthyResult({ acquired: true });
    let inFlightChecks = 0;
    let maxInFlightChecks = 0;
    let sent = 0;
    let heartbeatDuringGeneration = 0;
    let inGeneration = false;

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: async (request) => {
        checkLog.push(request.phase);
        if (request.phase === "idle" && inGeneration) {
          heartbeatDuringGeneration += 1;
        }
        inFlightChecks += 1;
        maxInFlightChecks = Math.max(maxInFlightChecks, inFlightChecks);
        try {
          if (request.phase === "idle") {
            return await renewal.promise;
          }
          return healthy;
        } finally {
          inFlightChecks -= 1;
        }
      },
    });

    await session.start();
    expect(vi.getTimerCount()).toBe(1);

    // 2m idle tick opens renewal; hold it open while starting generation.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(inFlightChecks).toBe(1);

    const sending = session.beforeAttempt().then((result) => {
      if (result.ok) {
        sent += 1;
      }
      return result;
    });
    expect(sent).toBe(0);
    expect(inFlightChecks).toBe(1);
    expect(checkLog).toEqual(["start", "idle"]);

    renewal.resolve(healthy);
    const sendResult = await sending;
    expect(sendResult.ok).toBe(true);
    expect(sent).toBe(1);
    expect(maxInFlightChecks).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Long generation beyond idle period: zero heartbeats and retry ok.
    inGeneration = true;
    await vi.advanceTimersByTimeAsync(360_000);
    expect(heartbeatDuringGeneration).toBe(0);
    const retryResult = await session.beforeAttempt();
    expect(retryResult.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(heartbeatDuringGeneration).toBe(0);

    inGeneration = false;
    const completeResult = await session.complete({ verifiedInput: 8192 });
    expect(completeResult.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 8192/131072 · 22.0 GiB",
    );

    await session.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(checkLog).toEqual([
      "start",
      "idle",
      "request",
      "request",
      "complete",
    ]);
  });

  it("skips a queued idle heartbeat when generation is reserved before heartbeat I/O", async () => {
    const owner = createSessionOwner();
    const checkLog: ChildReadinessPhase[] = [];
    const scheduledCallbacks: Array<() => void> = [];
    const customClock: SessionClock = {
      setTimeout: (callback) => {
        scheduledCallbacks.push(callback);
        return { unref: _noop };
      },
      clearTimeout: _noop,
    };
    const firstComplete = _createDeferred<ReadinessResult>();
    const session = createSession({
      owner,
      clock: customClock,
      publish: _noop,
      check: (request) => {
        checkLog.push(request.phase);
        if (request.phase === "complete") {
          return firstComplete.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    const idleCallback = scheduledCallbacks[0];
    expect(idleCallback).toBeDefined();

    // Queue a complete check, then simulate a timer callback behind it.
    const completing = session.complete();
    idleCallback?.();

    // Reserve generation before the queued idle callback reaches I/O.
    expect(session.reserveAttempt()).toBe(true);
    firstComplete.resolve(_healthyResult());
    await completing;
    await _flushMicrotasks();

    expect(checkLog).toEqual(["start", "complete"]);
    await session.dispose();
  });

  it("preserves a new turn reservation when beforeAttempt queues behind prior complete", async () => {
    const owner = createSessionOwner();
    const completeDeferred = _createDeferred<ReadinessResult>();
    const requestDeferred = _createDeferred<ReadinessResult>();
    let requestCount = 0;

    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        if (request.phase === "complete") {
          return completeDeferred.promise;
        }
        if (request.phase === "request") {
          requestCount += 1;
          return requestCount === 2
            ? requestDeferred.promise
            : Promise.resolve(_healthyResult());
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    await session.beforeAttempt();
    const finishingTurn1 = session.complete();
    const startingTurn2 = session.beforeAttempt();

    completeDeferred.resolve(_healthyResult());
    await finishingTurn1;
    // Turn 2's generation reservation must stay active after Turn 1 completes.
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    requestDeferred.resolve(_healthyResult());
    await startingTurn2;
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("renews before acceptance when long generation shortens lease to 5m via Task 3 readiness", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const warnings: string[] = [];
    const acquireStarted = _createDeferred<void>();
    const transport = _createFakeOllamaTransport({
      expiresAtMs: Date.now() + 600_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });
    let disposedCount = 0;

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: async () => {
        disposedCount += 1;
        await ollama.close();
      },
    });

    const started = await session.start();
    expect(started.ok).toBe(true);
    expect(_countGenerateRequests(transport.requests)).toBe(0);

    // Advance 2m -> remaining is 8m (<10m) so idle tick renews.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(_countGenerateRequests(transport.requests)).toBe(1);

    // Begin generation and advance 6m without any idle heartbeat.
    const beforeSend = await session.beforeAttempt();
    expect(beforeSend.ok).toBe(true);
    const requestCountBeforeLongGen = transport.requests.length;
    await vi.advanceTimersByTimeAsync(360_000);
    expect(transport.requests).toHaveLength(requestCountBeforeLongGen);

    // Chat resets expiry to 5m; defer acquire so renewal precedes acceptance.
    transport.state.expiresAtMs = Date.now() + 300_000;
    transport.state.deferAcquire = true;
    transport.state.onAcquireStarted = () => {
      acquireStarted.resolve();
    };
    let accepted = false;
    const completing = session
      .complete({ verifiedInput: 5120 })
      .then((result) => {
        accepted = result.ok;
        return result;
      });
    await acquireStarted.promise;
    expect(accepted).toBe(false);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
    );

    transport.state.expiresAtMs = Date.now() + 600_000;
    transport.state.pendingAcquire?.resolve(
      _createJsonResponse({
        payload: createSyntheticAcquirePayload({
          created_at: new Date(Date.now()).toISOString(),
        }),
      }),
    );
    const completed = await completing;
    expect(completed.ok).toBe(true);
    expect(accepted).toBe(true);
    expect(completed.ok && completed.resident.acquired).toBe(true);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 5120/131072 · 22.0 GiB",
    );
    expect(warnings).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // Natural shutdown sends zero release requests and closes adapter once.
    const requestCountBeforeDispose = transport.requests.length;
    await session.dispose();
    await session.dispose();
    expect(transport.requests).toHaveLength(requestCountBeforeDispose);
    expect(disposedCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("blocks and leaves verified input unchanged when post-chat renewal fails", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const failures: SessionFailure[] = [];
    const transport = _createFakeOllamaTransport({
      expiresAtMs: Date.now() + 600_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    expect((await session.start()).ok).toBe(true);
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.expiresAtMs = Date.now() + 300_000;
    transport.state.failAcquire = true;

    const failedComplete = await session.complete({ verifiedInput: 6000 });
    expect(failedComplete.ok).toBe(false);
    expect(failures).toHaveLength(1);
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(published.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("preserves a finite 30m pre-existing lease until chat shortens it to 5m", async () => {
    const owner = createSessionOwner();
    const warnings: string[] = [];
    const published: Array<string | undefined> = [];
    const transport = _createFakeOllamaTransport({
      expiresAtMs: Date.now() + 1_800_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    // Finite 30m lease passes start, 2m idle tick, and request with 0 acquires.
    const started = await session.start();
    expect(started.ok).toBe(true);
    expect(started.ok && started.resident.hasLongerLease).toBe(true);
    expect(started.ok && started.resident.isIndefiniteLease).toBe(false);
    expect(_countGenerateRequests(transport.requests)).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(_countGenerateRequests(transport.requests)).toBe(0);

    expect((await session.beforeAttempt()).ok).toBe(true);
    expect(_countGenerateRequests(transport.requests)).toBe(0);

    // Chat shortens the 30m lease to 5m: complete warns and renews to 10m.
    transport.state.expiresAtMs = Date.now() + 300_000;
    const completed = await session.complete({ verifiedInput: 3072 });
    expect(completed.ok).toBe(true);
    expect(completed.ok && completed.resident.acquired).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("shortened");
    expect(_countGenerateRequests(transport.requests)).toBe(1);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 3072/131072 · 22.0 GiB",
    );
    expect(vi.getTimerCount()).toBe(1);

    await session.dispose();
  });

  it("preserves indefinite pre-existing leases, reports chat shortening, and refuses unsafe mixed renewal", async () => {
    const owner = createSessionOwner();
    const warnings: string[] = [];
    const failures: SessionFailure[] = [];
    const published: Array<string | undefined> = [];
    const transport = _createFakeOllamaTransport({
      expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      foreignModels: [{ name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA }],
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    // Mixed inventory with indefinite lease passes start/idle without acquire.
    expect((await session.start()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(_countGenerateRequests(transport.requests)).toBe(0);

    // Solo target whose indefinite lease shortened to 5m warns and renews.
    transport.state.foreignModels = [];
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.expiresAtMs = Date.now() + 300_000;
    const completed = await session.complete({ verifiedInput: 2048 });
    expect(completed.ok).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("shortened");
    expect(_countGenerateRequests(transport.requests)).toBe(1);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 2048/131072 · 22.0 GiB",
    );

    // Mixed inventory under 10m remaining fails closed without calling acquire.
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.foreignModels = [
      { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
    ];
    transport.state.expiresAtMs = Date.now() + 300_000;
    const failedComplete = await session.complete({ verifiedInput: 9999 });
    expect(failedComplete.ok).toBe(false);
    expect(_countGenerateRequests(transport.requests)).toBe(1);
    expect(failures).toHaveLength(1);
    expect(published.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("defensively forbids the launch phase in createReadinessCheck and never cold-loads in child sessions", async () => {
    const acquireCalls: number[] = [];
    const check = createReadinessCheck({
      ollama: {
        installed: () => {
          return Promise.resolve({
            ok: true,
            value: createInstalledObservation(),
          });
        },
        configuration: () => {
          return Promise.resolve({
            ok: true,
            value: createConfigurationObservation(),
          });
        },
        residents: () => {
          return Promise.resolve({
            ok: true,
            value: createResidentsObservation({ target: undefined }),
          });
        },
        acquire: () => {
          acquireCalls.push(1);
          return Promise.resolve({
            ok: true,
            value: createAcquireObservation(),
          });
        },
      },
      now: () => {
        return Date.now();
      },
    });

    const controller = new AbortController();
    expect(() => {
      return check({
        phase: "launch" as unknown as ChildReadinessPhase,
        signal: controller.signal,
        previous: undefined,
      });
    }).toThrow(/launch/i);

    const startResult = await check({
      phase: "start",
      signal: controller.signal,
      previous: undefined,
    });
    expect(startResult.ok).toBe(false);
    expect(!startResult.ok && startResult.code).toBe("absent-during-session");
    expect(acquireCalls).toEqual([]);
  });

  it("handles cancellation during every await without latching failure or losing timers", async () => {
    const owner = createSessionOwner();
    const failures: SessionFailure[] = [];
    const published: Array<string | undefined> = [];
    const startDeferred = _createDeferred<ReadinessResult>();
    const idleDeferred = _createDeferred<ReadinessResult>();
    const requestDeferred = _createDeferred<ReadinessResult>();
    const completeDeferred = _createDeferred<ReadinessResult>();
    let startAttempts = 0;

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: (request) => {
        if (request.phase === "start") {
          startAttempts += 1;
          return startAttempts === 1
            ? _awaitDeferredWithAbort({
                deferred: startDeferred,
                signal: request.signal,
              })
            : Promise.resolve(_healthyResult());
        }
        if (request.phase === "idle") {
          return idleDeferred.promise;
        }
        if (request.phase === "request") {
          return _awaitDeferredWithAbort({
            deferred: requestDeferred,
            signal: request.signal,
          });
        }
        return _awaitDeferredWithAbort({
          deferred: completeDeferred,
          signal: request.signal,
        });
      },
    });

    // 1. Caller abort during start.
    const startAbort = new AbortController();
    const firstStart = session.start(startAbort.signal);
    const startCancelError = new Error("caller aborted start");
    startAbort.abort(startCancelError);
    await expect(firstStart).rejects.toBe(startCancelError);
    expect(session.isReady()).toBe(false);
    expect(failures).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // Succeed start on retry.
    expect((await session.start()).ok).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // 2. Caller abort while beforeAttempt waits behind open idle renewal.
    await vi.advanceTimersByTimeAsync(120_000);
    const queuedAbort = new AbortController();
    const queuedAttempt = session.beforeAttempt(queuedAbort.signal);
    const queuedCancelError = new Error("caller aborted queued attempt");
    queuedAbort.abort(queuedCancelError);
    await expect(queuedAttempt).rejects.toBe(queuedCancelError);
    expect(failures).toEqual([]);

    // Renewal resolves cleanly and rearms exactly one idle timer.
    idleDeferred.resolve(_healthyResult());
    await _flushMicrotasks();
    expect(vi.getTimerCount()).toBe(1);

    // 3. Caller abort during request check itself.
    const requestAbort = new AbortController();
    const activeAttempt = session.beforeAttempt(requestAbort.signal);
    const requestCancelError = new Error("caller aborted request");
    requestAbort.abort(requestCancelError);
    await expect(activeAttempt).rejects.toBe(requestCancelError);
    await _flushMicrotasks();
    expect(failures).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // Idempotent cancelAttempt keeps exactly one timer.
    session.cancelAttempt();
    session.cancelAttempt();
    expect(vi.getTimerCount()).toBe(1);

    // 4. Caller abort during complete check leaves verified input unchanged.
    expect(session.reserveAttempt()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const completeAbort = new AbortController();
    const activeComplete = session.complete({
      verifiedInput: 7777,
      signal: completeAbort.signal,
    });
    const completeCancelError = new Error("caller aborted complete");
    completeAbort.abort(completeCancelError);
    await expect(activeComplete).rejects.toBe(completeCancelError);
    await _flushMicrotasks();
    expect(failures).toEqual([]);
    expect(published.at(-1)).not.toContain("7777");
    session.cancelAttempt();
    expect(vi.getTimerCount()).toBe(1);

    await session.dispose();
  });

  it("handles idle failure, retains unexpected rejections, and latches before releasing the queue", async () => {
    const owner = createSessionOwner();
    const failures: SessionFailure[] = [];
    const published: Array<string | undefined> = [];
    const checkLog: ChildReadinessPhase[] = [];

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: (request) => {
        checkLog.push(request.phase);
        if (request.phase === "idle") {
          return Promise.resolve(_failureResult({ code: "expired-lease" }));
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
    );

    // Idle failure synchronously replaces ready with blocked and aborts.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(failures).toHaveLength(1);
    expect(session.signal.aborted).toBe(true);
    expect(session.isReady()).toBe(false);
    expect(published.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);
    expect((await session.beforeAttempt()).ok).toBe(false);
    expect(checkLog).toEqual(["start", "idle"]);
    await session.dispose();

    // Unexpected rejection retains original error and latches before next op.
    const owner2 = createSessionOwner();
    const failures2: SessionFailure[] = [];
    const checkLog2: ChildReadinessPhase[] = [];
    const requestError = new Error("unexpected socket crash");
    const deferredRequest = _createDeferred<ReadinessResult>();
    const session2 = createSession({
      owner: owner2,
      publish: _noop,
      onFailure: (failure) => {
        failures2.push(failure);
      },
      check: (request) => {
        checkLog2.push(request.phase);
        if (request.phase === "request") {
          return deferredRequest.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session2.start();
    const firstAttempt = session2.beforeAttempt();
    const queuedComplete = session2.complete();
    deferredRequest.reject(requestError);

    await expect(firstAttempt).rejects.toBe(requestError);
    const queuedResult = await queuedComplete;
    expect(queuedResult.ok).toBe(false);
    expect(failures2).toHaveLength(1);
    expect(failures2[0]?.cause).toBe(requestError);
    expect(checkLog2).toEqual(["start", "request"]);
    expect(vi.getTimerCount()).toBe(0);
    await session2.dispose();
  });

  it("handles repeated startup serially and enforces single first failure on reentrant failures", async () => {
    const owner = createSessionOwner();
    const firstStartDeferred = _createDeferred<ReadinessResult>();
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;

    const session = createSession({
      owner,
      publish: _noop,
      check: async () => {
        calls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (calls === 1) {
            return await firstStartDeferred.promise;
          }
          return _healthyResult();
        } finally {
          inFlight -= 1;
        }
      },
    });

    const startOne = session.start();
    const startTwo = session.start();
    expect(inFlight).toBe(1);
    firstStartDeferred.resolve(_healthyResult());
    expect((await startOne).ok).toBe(true);
    expect((await startTwo).ok).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    // Sequential repeated start retains a single timer.
    expect((await session.start()).ok).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await session.dispose();

    // Failing concurrent start blocks the second with zero extra I/O.
    const failStartOwner = createSessionOwner();
    const failStartDeferred = _createDeferred<ReadinessResult>();
    const failStartFailures: SessionFailure[] = [];
    let failStartCalls = 0;
    const failStartSession = createSession({
      owner: failStartOwner,
      publish: _noop,
      onFailure: (failure) => {
        failStartFailures.push(failure);
      },
      check: () => {
        failStartCalls += 1;
        return failStartDeferred.promise;
      },
    });
    const failingOne = failStartSession.start();
    const failingTwo = failStartSession.start();
    failStartDeferred.resolve(
      _failureResult({ code: "absent-during-session" }),
    );
    expect((await failingOne).ok).toBe(false);
    expect((await failingTwo).ok).toBe(false);
    expect(failStartCalls).toBe(1);
    expect(failStartFailures).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await failStartSession.dispose();

    // Reentrant failure from publish/onFailure preserves only first failure.
    const owner2 = createSessionOwner();
    const reported: SessionFailure[] = [];
    const statuses: Array<string | undefined> = [];
    const firstFailure: SessionFailure = {
      available: false,
      code: "first-fault",
      message: "First fault occurred.",
      fix: "Relaunch Magpie.",
    };
    const secondFailure: SessionFailure = {
      available: false,
      code: "second-fault",
      message: "Second fault occurred.",
      fix: "Ignore.",
    };
    const thirdFailure: SessionFailure = {
      available: false,
      code: "third-fault",
      message: "Third fault occurred.",
      fix: "Ignore.",
    };

    const holder: { session: ReturnType<typeof createSession> | undefined } = {
      session: undefined,
    };
    let reenteredPublish = false;
    holder.session = createSession({
      owner: owner2,
      publish: (status) => {
        statuses.push(status);
        if (
          status?.startsWith("blocked") &&
          !reenteredPublish &&
          holder.session !== undefined
        ) {
          reenteredPublish = true;
          holder.session.fail(secondFailure);
        }
      },
      onFailure: (failure) => {
        reported.push(failure);
        holder.session?.fail(thirdFailure);
      },
      check: () => {
        return Promise.resolve(_healthyResult());
      },
    });

    await holder.session.start();
    holder.session.fail(firstFailure);
    expect(reported).toHaveLength(1);
    expect(reported[0]?.code).toBe("first-fault");
    expect(owner2.getFailure()?.code).toBe("first-fault");
    expect(statuses.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);
    await holder.session.dispose();
  });

  it("isolates two sessions in one process across clean replacement, interrupted shutdown, stale rejections, and latched failures", async () => {
    const owner = createSessionOwner();
    const published1: Array<string | undefined> = [];
    const published2: Array<string | undefined> = [];
    const failures: SessionFailure[] = [];
    const staleIdleDeferred = _createDeferred<ReadinessResult>();
    const abortSawCurrent: boolean[] = [];
    let firstDisposed = 0;

    const first = createSession({
      owner,
      publish: (status) => {
        published1.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      onDispose: () => {
        firstDisposed += 1;
      },
      check: (request) => {
        if (request.phase === "idle") {
          return staleIdleDeferred.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });
    first.signal.addEventListener("abort", () => {
      abortSawCurrent.push(owner.isCurrent(first.identity));
    });

    await first.start();
    await vi.advanceTimersByTimeAsync(120_000);

    // Replace without dispose (interrupted shutdown): clear owner before abort.
    let secondPublishClosed = false;
    const second = createSession({
      owner,
      publish: (status) => {
        if (secondPublishClosed) {
          throw new Error("Stale callback read an invalid pi context!");
        }
        published2.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: () => {
        return Promise.resolve(_healthyResult());
      },
    });

    expect(first.identity).not.toBe(second.identity);
    expect(owner.isCurrent(first.identity)).toBe(false);
    expect(owner.isCurrent(second.identity)).toBe(true);
    expect(abortSawCurrent).toEqual([false]);
    expect(firstDisposed).toBe(1);

    // Late rejection from first session must not latch or touch UI.
    const publish1CountAfterReplacement = published1.length;
    staleIdleDeferred.reject(new Error("stale socket failure"));
    await _flushMicrotasks();
    expect(owner.getFailure()).toBeUndefined();
    expect(failures).toEqual([]);
    expect(published1).toHaveLength(publish1CountAfterReplacement);

    // Late dispose/fail on replaced first session must not clear second footer.
    first.fail({
      available: false,
      code: "stale-fail",
      message: "Stale fail.",
      fix: "Ignore.",
    });
    await first.dispose();
    expect(owner.getFailure()).toBeUndefined();
    expect(published1).toHaveLength(publish1CountAfterReplacement);

    // Second session runs cleanly and then latches a real failure.
    expect((await second.start()).ok).toBe(true);
    expect(published2.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
    );
    const latchedFailure: SessionFailure = {
      available: false,
      code: "runtime-latch",
      message: "Model residency lost.",
      fix: "Check `ollama ps`, then relaunch Magpie.",
    };
    second.fail(latchedFailure);
    expect(failures).toHaveLength(1);
    expect(published2.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );

    // Clean dispose removes only outgoing footer, then simulate dead context.
    await second.dispose();
    expect(published2.at(-1)).toBeUndefined();
    secondPublishClosed = true;

    // Third session inherits latched failure across reload with zero HTTP.
    const published3: Array<string | undefined> = [];
    const thirdChecks: SessionCheckRequest[] = [];
    const third = createSession({
      owner,
      publish: (status) => {
        published3.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: (request) => {
        thirdChecks.push(request);
        return Promise.resolve(_healthyResult());
      },
    });

    expect(third.isReady()).toBe(false);
    expect(third.getFailure()?.code).toBe("runtime-latch");
    expect(published3).toEqual([
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    ]);
    const thirdStart = await third.start();
    expect(thirdStart.ok).toBe(false);
    expect(!thirdStart.ok && thirdStart.failure.code).toBe("runtime-latch");
    expect(thirdChecks).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    await third.dispose();
    expect(published3.at(-1)).toBeUndefined();
  });

  it("clears ownership before aborting pending work and suppresses stale resolutions across all phases", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const abortSawCurrent: boolean[] = [];
    const pendingStart = _createDeferred<ReadinessResult>();

    const session1 = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: (request) => {
        request.signal.addEventListener(
          "abort",
          () => {
            abortSawCurrent.push(owner.isCurrent(session1.identity));
          },
          { once: true },
        );
        return pendingStart.promise;
      },
    });

    const starting = session1.start();
    await session1.dispose();
    await expect(starting).rejects.toThrow();
    expect(abortSawCurrent).toEqual([false]);
    expect(published.at(-1)).toBeUndefined();

    // Resolving the stale pending promise later must not publish or arm timers.
    const publishCountAfterDispose = published.length;
    pendingStart.resolve(_healthyResult());
    await _flushMicrotasks();
    expect(published).toHaveLength(publishCountAfterDispose);
    expect(owner.getFailure()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    // Dispose during open beforeAttempt and open complete clears cleanly too.
    const pendingRequest = _createDeferred<ReadinessResult>();
    const pendingComplete = _createDeferred<ReadinessResult>();
    const session2 = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        if (request.phase === "request") {
          return pendingRequest.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });
    await session2.start();
    const openAttempt = session2.beforeAttempt();
    await session2.dispose();
    await expect(openAttempt).rejects.toThrow();
    pendingRequest.resolve(_healthyResult());
    await _flushMicrotasks();
    expect(vi.getTimerCount()).toBe(0);

    const session3 = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        if (request.phase === "complete") {
          return pendingComplete.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });
    await session3.start();
    await session3.beforeAttempt();
    const openComplete = session3.complete({ verifiedInput: 1234 });
    await session3.dispose();
    await expect(openComplete).rejects.toThrow();
    pendingComplete.resolve(_healthyResult());
    await _flushMicrotasks();
    expect(owner.getFailure()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps generation reserved when overlapping beforeAttempt aborts or cancelAttempt races pending beforeAttempt", async () => {
    const owner = createSessionOwner();
    const request1 = _createDeferred<ReadinessResult>();
    const request2 = _createDeferred<ReadinessResult>();
    const request3 = _createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];
    let requestCalls = 0;

    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "request") {
          requestCalls += 1;
          if (requestCalls === 1) {
            return _awaitDeferredWithAbort({
              deferred: request1,
              signal: request.signal,
            });
          }
          if (requestCalls === 2) {
            return request2.promise;
          }
          return request3.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    expect(vi.getTimerCount()).toBe(1);

    // 1. Overlapping beforeAttempt: first aborts while second stays queued.
    const abort1 = new AbortController();
    const attempt1 = session.beforeAttempt(abort1.signal);
    const attempt2 = session.beforeAttempt();
    const abortErr1 = new Error("first attempt aborted");
    abort1.abort(abortErr1);
    await expect(attempt1).rejects.toBe(abortErr1);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    request2.resolve(_healthyResult());
    const outcome2 = await attempt2;
    expect(outcome2.ok).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(360_000);
    expect(
      phases.filter((phase) => {
        return phase === "idle";
      }),
    ).toHaveLength(0);

    // 2. cancelAttempt while a new beforeAttempt is pending must not arm timer.
    const attempt3 = session.beforeAttempt();
    session.cancelAttempt();
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    request3.resolve(_healthyResult());
    const outcome3 = await attempt3;
    expect(outcome3.ok).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(360_000);
    expect(
      phases.filter((phase) => {
        return phase === "idle";
      }),
    ).toHaveLength(0);

    // Completing ends generation and rearms exactly one idle timer.
    expect((await session.complete()).ok).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await session.dispose();
    expect(vi.getTimerCount()).toBe(0);

    // 3. When all overlapping attempts abort, reservation releases and rearms.
    const abortA = new AbortController();
    const abortB = new AbortController();
    const neverResolving = _createDeferred<ReadinessResult>();
    const owner2 = createSessionOwner();
    const session2 = createSession({
      owner: owner2,
      publish: _noop,
      check: (request) => {
        if (request.phase === "request") {
          return _awaitDeferredWithAbort({
            deferred: neverResolving,
            signal: request.signal,
          });
        }
        return Promise.resolve(_healthyResult());
      },
    });
    await session2.start();
    const overlapA = session2.beforeAttempt(abortA.signal);
    const overlapB = session2.beforeAttempt(abortB.signal);
    const errA = new Error("abort A");
    const errB = new Error("abort B");
    abortA.abort(errA);
    await expect(overlapA).rejects.toBe(errA);
    expect(session2.getSnapshot().isGenerating).toBe(true);
    abortB.abort(errB);
    await expect(overlapB).rejects.toBe(errB);
    await _flushMicrotasks();
    expect(session2.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    await session2.dispose();
  });

  it("returns rejected Promises instead of throwing sync on pre-aborted signals and disposed or replaced sessions", async () => {
    const owner = createSessionOwner();
    const checkCalls: ChildReadinessPhase[] = [];
    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        checkCalls.push(request.phase);
        return Promise.resolve(_healthyResult());
      },
    });

    const preAborted = new AbortController();
    const preAbortError = new Error("already aborted");
    preAborted.abort(preAbortError);

    // Pre-aborted signals must return rejected Promises without sync throw.
    const startRejected = session.start(preAborted.signal);
    await expect(startRejected).rejects.toBe(preAbortError);
    expect(checkCalls).toEqual([]);

    expect((await session.start()).ok).toBe(true);
    const attemptRejected = session.beforeAttempt(preAborted.signal);
    await expect(attemptRejected).rejects.toBe(preAbortError);
    const completeRejected = session.complete({ signal: preAborted.signal });
    await expect(completeRejected).rejects.toBe(preAbortError);
    expect(checkCalls).toEqual(["start"]);
    expect(owner.getFailure()).toBeUndefined();

    // Calls after dispose must return rejected Promises without sync throw.
    await session.dispose();
    const disposedStart = session.start();
    await expect(disposedStart).rejects.toThrow(/disposed/i);
    const disposedAttempt = session.beforeAttempt();
    await expect(disposedAttempt).rejects.toThrow(/disposed/i);
    const disposedComplete = session.complete();
    await expect(disposedComplete).rejects.toThrow(/disposed/i);

    // Calls after replacement must return rejected Promises without sync throw.
    const sessionA = createSession({
      owner,
      publish: _noop,
      check: () => {
        return Promise.resolve(_healthyResult());
      },
    });
    await sessionA.start();
    const sessionB = createSession({
      owner,
      publish: _noop,
      check: () => {
        return Promise.resolve(_healthyResult());
      },
    });
    const replacedStart = sessionA.start();
    await expect(replacedStart).rejects.toThrow(/replaced/i);
    const replacedAttempt = sessionA.beforeAttempt();
    await expect(replacedAttempt).rejects.toThrow(/replaced/i);
    const replacedComplete = sessionA.complete();
    await expect(replacedComplete).rejects.toThrow(/replaced/i);
    await sessionB.dispose();
  });

  it("settles immediately when abort fires synchronously inside check or publish before listener attachment", async () => {
    // 1. Synchronous caller abort inside check with a never-settling promise.
    const owner1 = createSessionOwner();
    const abortInsideCheck = new AbortController();
    const checkAbortErr = new Error("aborted synchronously inside check");
    const stuckDeferred = _createDeferred<ReadinessResult>();
    const session1 = createSession({
      owner: owner1,
      publish: _noop,
      check: (request) => {
        if (request.phase === "request") {
          abortInsideCheck.abort(checkAbortErr);
          return stuckDeferred.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });
    await session1.start();
    await expect(session1.beforeAttempt(abortInsideCheck.signal)).rejects.toBe(
      checkAbortErr,
    );
    expect(session1.getSnapshot().isGenerating).toBe(false);
    expect(owner1.getFailure()).toBeUndefined();
    await session1.dispose();

    // 2. Synchronous dispose inside check settles immediately without hanging.
    const owner2 = createSessionOwner();
    const holder2: { session: ReturnType<typeof createSession> | undefined } = {
      session: undefined,
    };
    const stuckStart = _createDeferred<ReadinessResult>();
    holder2.session = createSession({
      owner: owner2,
      publish: _noop,
      check: () => {
        void holder2.session?.dispose();
        return stuckStart.promise;
      },
    });
    await expect(holder2.session.start()).rejects.toThrow(/disposed/i);
    expect(owner2.getFailure()).toBeUndefined();

    // 3. Synchronous fail inside check resolves with the latched failure.
    const owner3 = createSessionOwner();
    const holder3: { session: ReturnType<typeof createSession> | undefined } = {
      session: undefined,
    };
    const syncFailure: SessionFailure = {
      available: false,
      code: "sync-fault",
      message: "Failed synchronously inside check.",
      fix: "Relaunch Magpie.",
    };
    const stuckFail = _createDeferred<ReadinessResult>();
    holder3.session = createSession({
      owner: owner3,
      publish: _noop,
      check: () => {
        holder3.session?.fail(syncFailure);
        return stuckFail.promise;
      },
    });
    const failedOutcome = await holder3.session.start();
    expect(failedOutcome.ok).toBe(false);
    expect(!failedOutcome.ok && failedOutcome.failure.code).toBe("sync-fault");
    await holder3.session.dispose();

    // 4. Synchronous caller abort inside publish skips check without hanging.
    const owner4 = createSessionOwner();
    const abortInsidePublish = new AbortController();
    const publishAbortErr = new Error("aborted synchronously inside publish");
    let checkCalls4 = 0;
    let shouldAbortOnWaiting = false;
    const session4 = createSession({
      owner: owner4,
      publish: (status) => {
        if (shouldAbortOnWaiting && status?.startsWith("waiting")) {
          abortInsidePublish.abort(publishAbortErr);
        }
      },
      check: () => {
        checkCalls4 += 1;
        return Promise.resolve(_healthyResult());
      },
    });
    await session4.start();
    shouldAbortOnWaiting = true;
    await expect(
      session4.beforeAttempt(abortInsidePublish.signal),
    ).rejects.toBe(publishAbortErr);
    expect(checkCalls4).toBe(1);
    expect(session4.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await session4.dispose();
  });

  it("does not clear a replacement footer if an abort listener claims ownership during dispose", async () => {
    const owner = createSessionOwner();
    const sharedFooter: Array<string | undefined> = [];
    const session1 = createSession({
      owner,
      publish: (status) => {
        sharedFooter.push(status);
      },
      check: () => {
        return Promise.resolve(_healthyResult());
      },
    });
    await session1.start();

    let replacement: ReturnType<typeof createSession> | undefined;
    session1.signal.addEventListener(
      "abort",
      () => {
        replacement = createSession({
          owner,
          publish: (status) => {
            sharedFooter.push(status);
          },
          check: () => {
            return Promise.resolve(_healthyResult());
          },
        });
      },
      { once: true },
    );

    await session1.dispose();
    expect(replacement).toBeDefined();
    // Outgoing dispose must not append undefined after replacement published.
    expect(sharedFooter.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    await replacement?.dispose();
  });

  it("keeps Turn 2 reserveAttempt intact when an aborted complete unwinds behind a retried complete", async () => {
    const owner = createSessionOwner();
    const complete1Deferred = _createDeferred<ReadinessResult>();
    const complete2Deferred = _createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];
    let completeCalls = 0;

    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "complete") {
          completeCalls += 1;
          return completeCalls === 1
            ? complete1Deferred.promise
            : complete2Deferred.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    await session.beforeAttempt();

    // 1. Start complete #1 and abort it while its check is still unwinding.
    const abort1 = new AbortController();
    const abortErr1 = new Error("aborted complete #1");
    const complete1 = session.complete({ signal: abort1.signal });
    abort1.abort(abortErr1);
    await expect(complete1).rejects.toBe(abortErr1);

    // 2. Retry complete #2 for the same generation while #1 unwinds.
    const complete2 = session.complete({ verifiedInput: 4096 });
    complete1Deferred.reject(abortErr1);
    await _flushMicrotasks();
    expect(completeCalls).toBe(2);

    // 3. Turn 2 reserves while retried complete #2 is still in flight.
    expect(session.reserveAttempt()).toBe(true);

    // 4. Retried complete #2 finishes; Turn 2 must stay reserved with 0 timers.
    complete2Deferred.resolve(_healthyResult());
    expect((await complete2).ok).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(360_000);
    expect(
      phases.filter((phase) => {
        return phase === "idle";
      }),
    ).toHaveLength(0);

    await session.dispose();
  });

  it("keeps Turn 2 reserveAttempt intact when a queued complete aborts behind an active complete", async () => {
    const owner = createSessionOwner();
    const complete1Deferred = _createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];

    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "complete") {
          return complete1Deferred.promise;
        }
        return Promise.resolve(_healthyResult());
      },
    });

    await session.start();
    await session.beforeAttempt();

    // 1. Active complete #1 is in flight for Turn 1.
    const complete1 = session.complete({ verifiedInput: 4096 });

    // 2. Queued complete #2 aborts before complete #1 settles.
    const abort2 = new AbortController();
    const abortErr2 = new Error("aborted queued complete #2");
    const complete2 = session.complete({ signal: abort2.signal });
    abort2.abort(abortErr2);
    await expect(complete2).rejects.toBe(abortErr2);

    // 3. Turn 2 reserves while complete #1 is still in flight.
    expect(session.reserveAttempt()).toBe(true);

    // 4. Active complete #1 finishes; Turn 2 must stay reserved with 0 timers.
    complete1Deferred.resolve(_healthyResult());
    expect((await complete1).ok).toBe(true);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(360_000);
    expect(
      phases.filter((phase) => {
        return phase === "idle";
      }),
    ).toHaveLength(0);

    await session.dispose();
  });

  it.each([
    ["first-then-second", "first"],
    ["second-then-first", "second"],
  ] as const)(
    "runs fresh non-renewing complete proof while keeping renewal and idle timer deferred (%s)",
    async (_label, firstToComplete) => {
      const checks: Array<{
        phase: ChildReadinessPhase;
        allowRenew?: boolean;
      }> = [];
      const session = createSession({
        owner: createSessionOwner(),
        publish: _noop,
        check: (request) => {
          checks.push({ phase: request.phase, allowRenew: request.allowRenew });
          return Promise.resolve(_healthyResult());
        },
      });
      const tokenA = {};
      const tokenB = {};
      await session.start();
      await session.beforeAttempt({ reservationToken: tokenA });
      await session.beforeAttempt({ reservationToken: tokenB });
      expect(checks).toEqual([
        { phase: "start", allowRenew: true },
        { phase: "request", allowRenew: true },
        { phase: "request", allowRenew: false },
      ]);
      expect(vi.getTimerCount()).toBe(0);

      const first = firstToComplete === "first" ? tokenA : tokenB;
      const second = firstToComplete === "first" ? tokenB : tokenA;
      expect((await session.complete({ reservationToken: first })).ok).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(360_000);
      session.cancelAttempt(first);
      expect(session.getSnapshot().isGenerating).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: false });

      expect((await session.complete({ reservationToken: second })).ok).toBe(
        true,
      );
      expect(session.getSnapshot().isGenerating).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: true });
      await vi.advanceTimersByTimeAsync(SESSION_IDLE_HEARTBEAT_MS);
      expect(checks.at(-1)).toEqual({ phase: "idle", allowRenew: true });
      await session.dispose();
    },
  );

  it("runs deferred renewing complete check when the last overlapping stream cancels after another completed", async () => {
    const owner = createSessionOwner();
    const checks: Array<{ phase: ChildReadinessPhase; allowRenew?: boolean }> =
      [];
    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        checks.push({ phase: request.phase, allowRenew: request.allowRenew });
        return Promise.resolve(_healthyResult());
      },
    });
    const tokenA = {};
    const tokenB = {};

    await session.start();
    await session.beforeAttempt({ reservationToken: tokenA });
    await session.beforeAttempt({ reservationToken: tokenB });
    await session.complete({ reservationToken: tokenA });
    expect(checks).toEqual([
      { phase: "start", allowRenew: true },
      { phase: "request", allowRenew: true },
      { phase: "request", allowRenew: false },
      { phase: "complete", allowRenew: false },
    ]);
    expect(vi.getTimerCount()).toBe(0);

    session.cancelAttempt(tokenB);
    await _flushMicrotasks();
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: true });
    await session.dispose();
  });

  function _buildControlledResidentTarget(
    options: Readonly<{ residentPresent: boolean; expiresAtMs: number }>,
  ) {
    if (!options.residentPresent) {
      return undefined;
    }
    return {
      name: `${OBSERVED_MODEL_ID}:latest`,
      digest: OBSERVED_PINNED_DIGEST,
      size: SYNTHETIC_LOADED_SIZE,
      sizeVram: SYNTHETIC_LOADED_SIZE,
      contextLength: OBSERVED_CONTEXT_LENGTH,
      expiresAtMs: options.expiresAtMs,
      isIndefiniteLease:
        options.expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      runner: "mlx",
    };
  }

  type ControlledPolicyState = {
    nowMs: number;
    expiresAtMs: number;
    residentPresent: boolean;
    foreignIdentities: Array<{ name: string; digest: string }>;
    failAcquire: boolean;
  };

  function _resolveControlledAcquire(state: ControlledPolicyState) {
    if (state.failAcquire) {
      return {
        ok: false as const,
        failure: {
          available: false as const,
          message: "Simulated renewal failure.",
          fix: "Check `ollama ps` and relaunch Magpie.",
        },
      };
    }
    state.expiresAtMs = state.nowMs + 600_000;
    return { ok: true as const, value: createAcquireObservation() };
  }

  function _createControlledPolicyOllama(
    state: ControlledPolicyState,
    ops: string[],
  ) {
    return {
      installed: async () => {
        ops.push("installed");
        return { ok: true as const, value: createInstalledObservation() };
      },
      configuration: async () => {
        ops.push("configuration");
        return { ok: true as const, value: createConfigurationObservation() };
      },
      residents: async () => {
        ops.push("residents");
        const target = _buildControlledResidentTarget({
          residentPresent: state.residentPresent,
          expiresAtMs: state.expiresAtMs,
        });
        return {
          ok: true as const,
          value: createResidentsObservation({
            target,
            foreignIdentities: state.foreignIdentities,
          }),
        };
      },
      acquire: async () => {
        ops.push("acquire");
        return _resolveControlledAcquire(state);
      },
    };
  }

  function _createControlledPolicyMutators(state: ControlledPolicyState) {
    return {
      dropResident: () => {
        state.residentPresent = false;
      },
      setForeignIdentities: (
        identities: ReadonlyArray<Readonly<{ name: string; digest: string }>>,
      ) => {
        state.foreignIdentities = identities.map((entry) => {
          return { name: entry.name, digest: entry.digest };
        });
      },
      setFailAcquire: (shouldFail: boolean) => {
        state.failAcquire = shouldFail;
      },
      setRemainingMs: (remainingMs: number) => {
        state.expiresAtMs = state.nowMs + remainingMs;
      },
      advanceNow: (deltaMs: number) => {
        state.nowMs += deltaMs;
      },
    };
  }

  function _createControlledPolicySession(
    options: Readonly<{ initialLeaseMs?: number; isIndefinite?: boolean }> = {},
  ) {
    const state: ControlledPolicyState = {
      nowMs: FIXED_NOW_MS,
      expiresAtMs:
        options.isIndefinite === true
          ? READINESS_THRESHOLDS.indefiniteExpiresAtMs
          : FIXED_NOW_MS + (options.initialLeaseMs ?? 20 * 60_000),
      residentPresent: true,
      foreignIdentities: [],
      failAcquire: false,
    };
    const ops: string[] = [];
    const warnings: string[] = [];
    const owner = createSessionOwner();
    const session = createSession({
      owner,
      publish: _noop,
      check: createReadinessCheck({
        ollama: _createControlledPolicyOllama(state, ops),
        now: () => {
          return state.nowMs;
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
    });
    return {
      owner,
      session,
      ops,
      warnings,
      ..._createControlledPolicyMutators(state),
    };
  }

  it.each([
    ["primary-then-aux", "primary"],
    ["aux-then-primary", "aux"],
  ] as const)(
    "fails the first overlapping completion immediately on resident loss without publishing verified input (%s)",
    async (_label, firstRole) => {
      const harness = _createControlledPolicySession();
      const auxToken = {};
      await harness.session.start();
      await harness.session.beforeAttempt();
      await harness.session.beforeAttempt({ reservationToken: auxToken });
      harness.dropResident();

      const firstOpts =
        firstRole === "primary"
          ? { verifiedInput: 123 }
          : { reservationToken: auxToken, verifiedInput: 123 };
      const outcome = await harness.session.complete(firstOpts);

      expect(outcome.ok).toBe(false);
      expect(harness.session.isBlocked()).toBe(true);
      expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
      expect(harness.owner.getFailure()?.code).toBe("absent-during-session");
      await harness.session.dispose();
    },
  );

  it("verifies fresh residency when completing while a second admission is pending", async () => {
    const harness = _createControlledPolicySession();
    const pendingToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();

    const pendingAdmission = harness.session.beforeAttempt({
      reservationToken: pendingToken,
    });
    const completion = harness.session.complete({ verifiedInput: 123 });
    await pendingAdmission;
    harness.dropResident();

    const firstOutcome = await completion;
    expect(firstOutcome.ok).toBe(false);
    expect(harness.session.isBlocked()).toBe(true);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await harness.session.dispose();
  });

  it("keeps overlapping 5m completion pending until final renewal succeeds, publishing input and warning once", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    const opsBeforeSecond = harness.ops.length;

    const secondAdmission = await harness.session.beforeAttempt({
      reservationToken: auxToken,
    });
    expect(secondAdmission.ok).toBe(true);
    expect(harness.ops.slice(opsBeforeSecond)).not.toContain("acquire");
    expect(harness.warnings).toEqual([]);

    let firstSettled = false;
    const firstPending = harness.session
      .complete({ verifiedInput: 321 })
      .then((outcome) => {
        firstSettled = true;
        return outcome;
      });
    await _flushMicrotasks();
    expect(firstSettled).toBe(false);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(harness.ops).not.toContain("acquire");
    expect(harness.warnings).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    const opsBeforeLast = harness.ops.length;
    const lastDone = await harness.session.complete({
      reservationToken: auxToken,
    });
    const firstDone = await firstPending;
    expect(lastDone.ok).toBe(true);
    expect(firstDone.ok).toBe(true);
    expect(harness.ops.slice(opsBeforeLast)).toContain("acquire");
    expect(harness.session.getSnapshot().lastVerifiedInput).toBe(321);
    expect(harness.warnings).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await harness.session.dispose();
  });

  it("preserves an indefinite baseline warning and settles waiting completion when second stream cancels", async () => {
    const harness = _createControlledPolicySession({ isIndefinite: true });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);

    expect(
      (await harness.session.beforeAttempt({ reservationToken: auxToken })).ok,
    ).toBe(true);
    expect(harness.ops).not.toContain("acquire");

    let firstSettled = false;
    const firstPending = harness.session
      .complete({ verifiedInput: 222 })
      .then((outcome) => {
        firstSettled = true;
        return outcome;
      });
    await _flushMicrotasks();
    expect(firstSettled).toBe(false);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain("indefinite");
    expect(vi.getTimerCount()).toBe(0);

    harness.session.cancelAttempt(auxToken);
    const firstDone = await firstPending;
    expect(firstDone.ok).toBe(true);
    expect(harness.ops).toContain("acquire");
    expect(harness.session.getSnapshot().lastVerifiedInput).toBe(222);
    expect(harness.warnings).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await harness.session.dispose();
  });

  it("rejects waiting completion without publishing verified input when final renewal fails", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    await harness.session.beforeAttempt({ reservationToken: auxToken });

    const firstPending = harness.session.complete({ verifiedInput: 321 });
    await _flushMicrotasks();
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();

    harness.setFailAcquire(true);
    const lastOutcome = await harness.session.complete({
      reservationToken: auxToken,
    });
    const firstOutcome = await firstPending;
    expect(lastOutcome.ok).toBe(false);
    expect(firstOutcome.ok).toBe(false);
    expect(harness.session.isBlocked()).toBe(true);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await harness.session.dispose();
  });

  it("rejects waiting completion when sibling cancels and deferred renewal fails", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    await harness.session.beforeAttempt({ reservationToken: auxToken });

    const firstPending = harness.session.complete({ verifiedInput: 321 });
    await _flushMicrotasks();
    harness.setFailAcquire(true);
    harness.session.cancelAttempt(auxToken);

    const firstOutcome = await firstPending;
    expect(firstOutcome.ok).toBe(false);
    expect(harness.session.isBlocked()).toBe(true);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await harness.session.dispose();
  });

  it("aborts a waiting completion cleanly and releases its reservation without blocking sibling renewal", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    await harness.session.beforeAttempt({ reservationToken: auxToken });

    const waiterAbort = new AbortController();
    const firstPending = harness.session.complete({
      verifiedInput: 321,
      signal: waiterAbort.signal,
    });
    await _flushMicrotasks();

    waiterAbort.abort(new Error("waiter cancelled"));
    await expect(firstPending).rejects.toThrow("waiter cancelled");
    expect(harness.session.isBlocked()).toBe(false);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(harness.session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const lastOutcome = await harness.session.complete({
      reservationToken: auxToken,
    });
    expect(lastOutcome.ok).toBe(true);
    expect(harness.ops).toContain("acquire");
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(harness.session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await harness.session.dispose();
  });

  it("allows solo auxiliary renewal when primary only holds a logical preparation reservation", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    harness.setRemainingMs(90_000);

    expect(harness.session.reserveAttempt()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.session.getSnapshot().isGenerating).toBe(true);

    const auxAdmitted = await harness.session.beforeAttempt({
      reservationToken: auxToken,
    });
    expect(auxAdmitted.ok).toBe(true);
    expect(harness.ops).toContain("acquire");

    expect(
      (await harness.session.complete({ reservationToken: auxToken })).ok,
    ).toBe(true);
    expect(harness.session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    expect((await harness.session.beforeAttempt()).ok).toBe(true);
    expect((await harness.session.complete({ verifiedInput: 111 })).ok).toBe(
      true,
    );
    expect(harness.session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await harness.session.dispose();
  });

  it("allows auxiliary renewal and suppresses primary renewal when auxiliary admits before primary prepares", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    harness.setRemainingMs(90_000);

    expect(
      (await harness.session.beforeAttempt({ reservationToken: auxToken })).ok,
    ).toBe(true);
    expect(harness.ops).toContain("acquire");

    expect(harness.session.reserveAttempt()).toBe(true);
    harness.setRemainingMs(5 * 60_000);
    const opsBeforePrimary = harness.ops.length;
    expect((await harness.session.beforeAttempt()).ok).toBe(true);
    expect(harness.ops.slice(opsBeforePrimary)).not.toContain("acquire");

    harness.session.cancelAttempt(auxToken);
    expect((await harness.session.complete({ verifiedInput: 222 })).ok).toBe(
      true,
    );
    expect(harness.session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await harness.session.dispose();
  });

  it("reports shortened-lease warning once when overlapping request fails unsafe-mixed-renewal", async () => {
    const harness = _createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();

    harness.setRemainingMs(5 * 60_000);
    harness.setForeignIdentities([
      { name: "alpha:latest", digest: "b".repeat(64) },
    ]);

    const overlapOutcome = await harness.session.beforeAttempt({
      reservationToken: auxToken,
    });
    expect(overlapOutcome.ok).toBe(false);
    expect(harness.owner.getFailure()?.code).toBe("unsafe-mixed-renewal");
    expect(harness.ops).not.toContain("acquire");
    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain("shortened");

    const laterComplete = await harness.session.complete({
      verifiedInput: 321,
    });
    expect(laterComplete.ok).toBe(false);
    expect(harness.owner.getFailure()?.code).toBe("unsafe-mixed-renewal");
    expect(harness.ops).not.toContain("acquire");
    expect(harness.warnings).toHaveLength(1);
    await harness.session.dispose();
  });

  it("rejects caller-aborted overlapping completion without publishing input or releasing sibling stream", async () => {
    const gate = _createDeferred<ReadinessResult>();
    const session = createSession({
      owner: createSessionOwner(),
      publish: _noop,
      check: (request) => {
        return request.phase === "complete"
          ? gate.promise
          : Promise.resolve(_healthyResult());
      },
    });
    const tokenA = {};
    const tokenB = {};
    await session.start();
    await session.beforeAttempt({ reservationToken: tokenA });
    await session.beforeAttempt({ reservationToken: tokenB });

    const abortController = new AbortController();
    const pending = session.complete({
      reservationToken: tokenA,
      verifiedInput: 456,
      signal: abortController.signal,
    });
    abortController.abort(new Error("cancelled stream A"));
    await expect(pending).rejects.toThrow("cancelled stream A");
    session.cancelAttempt(tokenA);
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    gate.resolve(_healthyResult());
    expect((await session.complete({ reservationToken: tokenB })).ok).toBe(
      true,
    );
    expect(vi.getTimerCount()).toBe(1);
    await session.dispose();
  });

  it("omits unused wall-clock now() from the default session timer clock", () => {
    const clock = createDefaultSessionClock();
    expect("now" in clock).toBe(false);
  });

  type DriftStep = Readonly<{
    remainingMs: number;
    foreignIdentities?: ReadonlyArray<
      Readonly<{ name: string; digest: string }>
    >;
  }>;

  function _resolveDriftAcquire(failAcquire: boolean | undefined) {
    if (failAcquire) {
      return {
        ok: false as const,
        failure: {
          available: false as const,
          message: "Simulated renewal failure.",
          fix: "Check `ollama ps`, then relaunch Magpie.",
        },
      };
    }
    return { ok: true as const, value: createAcquireObservation() };
  }

  function _createScriptedDriftOllama(
    options: Readonly<{
      residentsSteps: readonly DriftStep[];
      failAcquire?: boolean;
      ops: string[];
    }>,
  ) {
    let stepIndex = 0;
    return {
      installed: async () => {
        options.ops.push("installed");
        return { ok: true as const, value: createInstalledObservation() };
      },
      configuration: async () => {
        options.ops.push("configuration");
        return { ok: true as const, value: createConfigurationObservation() };
      },
      residents: async () => {
        options.ops.push("residents");
        const step =
          options.residentsSteps[
            Math.min(stepIndex, options.residentsSteps.length - 1)
          ]!;
        stepIndex += 1;
        return {
          ok: true as const,
          value: createResidentsObservation({
            target: _buildControlledResidentTarget({
              residentPresent: true,
              expiresAtMs: FIXED_NOW_MS + step.remainingMs,
            }),
            foreignIdentities: step.foreignIdentities ?? [],
          }),
        };
      },
      acquire: async () => {
        options.ops.push("acquire");
        return _resolveDriftAcquire(options.failAcquire);
      },
    };
  }

  function _createDriftedSession(
    options: Readonly<{
      finalSteps: readonly DriftStep[];
      failAcquire?: boolean;
    }>,
  ) {
    const warm = { remainingMs: 20 * 60_000 };
    const fiveMin = { remainingMs: 5 * 60_000 };
    const ops: string[] = [];
    const owner = createSessionOwner();
    const ollama = _createScriptedDriftOllama({
      residentsSteps: [
        ...Array.from({ length: 6 }, () => {
          return warm;
        }),
        fiveMin,
        fiveMin,
        ...options.finalSteps,
      ],
      failAcquire: options.failAcquire,
      ops,
    });
    const session = createSession({
      owner,
      publish: _noop,
      check: createReadinessCheck({
        ollama,
        now: () => {
          return FIXED_NOW_MS;
        },
      }),
    });
    return { owner, session, ops };
  }

  async function _parkPrimaryAndRunDriftedAux(
    options: Readonly<{
      finalSteps: readonly DriftStep[];
      failAcquire?: boolean;
    }>,
  ) {
    const { owner, session, ops } = _createDriftedSession(options);
    const auxToken = {};
    await session.start();
    await session.beforeAttempt();
    await session.beforeAttempt({ reservationToken: auxToken });
    const firstPending = session.complete({ verifiedInput: 321 });
    await _flushMicrotasks();
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    const opsBeforeFinal = ops.length;
    const lastOutcome = await session.complete({ reservationToken: auxToken });
    const firstOutcome = await firstPending;
    return {
      owner,
      session,
      finalOps: ops.slice(opsBeforeFinal),
      firstOutcome,
      lastOutcome,
    };
  }

  it("renews solo lease before releasing waiters when final check PS drifts 20m to 5m at fixed clock", async () => {
    const result = await _parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000 },
        { remainingMs: 5 * 60_000 },
        { remainingMs: 10 * 60_000 },
      ],
    });
    expect(result.finalOps).toContain("acquire");
    expect(result.lastOutcome.ok && result.lastOutcome.resident.acquired).toBe(
      true,
    );
    expect(
      result.firstOutcome.ok && result.firstOutcome.resident.remainingMs,
    ).toBe(600_000);
    expect(result.session.getSnapshot().lastVerifiedInput).toBe(321);
    await result.session.dispose();
  });

  it("latches and rejects waiting completions when 20m-to-5m final renewal fails or misses 9m proof", async () => {
    const failedAcquire = await _parkPrimaryAndRunDriftedAux({
      finalSteps: [{ remainingMs: 20 * 60_000 }, { remainingMs: 5 * 60_000 }],
      failAcquire: true,
    });
    expect(failedAcquire.finalOps).toContain("acquire");
    expect(failedAcquire.lastOutcome.ok).toBe(false);
    expect(failedAcquire.firstOutcome.ok).toBe(false);
    expect(
      failedAcquire.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await failedAcquire.session.dispose();

    const shortPostAcquire = await _parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000 },
        { remainingMs: 5 * 60_000 },
        { remainingMs: 539_999 },
      ],
    });
    expect(shortPostAcquire.finalOps).toContain("acquire");
    expect(shortPostAcquire.lastOutcome.ok).toBe(false);
    expect(shortPostAcquire.firstOutcome.ok).toBe(false);
    expect(shortPostAcquire.owner.getFailure()?.code).toBe(
      "post-acquire-proof-failed",
    );
    expect(
      shortPostAcquire.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await shortPostAcquire.session.dispose();
  });

  it("latches unsafe-mixed-renewal without acquire when 20m-to-5m final PS has foreign resident", async () => {
    const foreign = [{ name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA }];
    const result = await _parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000, foreignIdentities: foreign },
        { remainingMs: 5 * 60_000, foreignIdentities: foreign },
      ],
    });
    expect(result.finalOps).not.toContain("acquire");
    expect(result.lastOutcome.ok).toBe(false);
    expect(result.firstOutcome.ok).toBe(false);
    expect(result.owner.getFailure()?.code).toBe("unsafe-mixed-renewal");
    expect(result.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await result.session.dispose();
  });

  it("relies on authoritative needsRenewal without repeating expiry predicate on 9m post-acquire", async () => {
    const owner = createSessionOwner();
    const auxToken = {};
    let completeCount = 0;
    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        if (request.phase !== "complete") {
          return Promise.resolve(_healthyResult());
        }
        completeCount += 1;
        return Promise.resolve(
          completeCount === 1
            ? _healthyResult({
                expiresAtMs: FIXED_NOW_MS + 300_000,
                needsRenewal: true,
              })
            : _healthyResult({
                expiresAtMs: FIXED_NOW_MS + 540_000,
                acquired: true,
                needsRenewal: false,
              }),
        );
      },
    });
    await session.start();
    await session.beforeAttempt();
    await session.beforeAttempt({ reservationToken: auxToken });
    const waiting = session.complete({ verifiedInput: 412 });
    await _flushMicrotasks();
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect((await session.complete({ reservationToken: auxToken })).ok).toBe(
      true,
    );
    expect((await waiting).ok).toBe(true);
    expect(session.getSnapshot().lastVerifiedInput).toBe(412);
    await session.dispose();
  });

  it("fails closed if a renewing complete check still reports needsRenewal true", async () => {
    const owner = createSessionOwner();
    const auxToken = {};
    const session = createSession({
      owner,
      publish: _noop,
      check: (request) => {
        if (request.phase !== "complete") {
          return Promise.resolve(_healthyResult());
        }
        return Promise.resolve(
          _healthyResult({
            expiresAtMs: FIXED_NOW_MS + 300_000,
            needsRenewal: true,
          }),
        );
      },
    });
    await session.start();
    await session.beforeAttempt();
    await session.beforeAttempt({ reservationToken: auxToken });
    const waiting = session.complete({ verifiedInput: 412 });
    await _flushMicrotasks();
    const finalOutcome = await session.complete({ reservationToken: auxToken });
    const waitedOutcome = await waiting;
    expect(finalOutcome.ok).toBe(false);
    expect(waitedOutcome.ok).toBe(false);
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await session.dispose();
  });

  function _buildWaiterHandoverProbeScript(
    options: Readonly<{ sessionUrl: string; obsUrl: string }>,
  ): string {
    return [
      `import { createReadinessCheck, createSession, createSessionOwner } from ${JSON.stringify(options.sessionUrl)};`,
      `import { FIXED_NOW_MS, OBSERVED_CONTEXT_LENGTH, OBSERVED_MODEL_ID, OBSERVED_PINNED_DIGEST, SYNTHETIC_LOADED_SIZE, createAcquireObservation, createConfigurationObservation, createInstalledObservation, createResidentsObservation } from ${JSON.stringify(options.obsUrl)};`,
      `const unhandled = [];`,
      `process.on("unhandledRejection", (err) => { unhandled.push(err instanceof Error ? err.message : String(err)); });`,
      `const target = (ms) => ({ name: OBSERVED_MODEL_ID + ":latest", digest: OBSERVED_PINNED_DIGEST, size: SYNTHETIC_LOADED_SIZE, sizeVram: SYNTHETIC_LOADED_SIZE, contextLength: OBSERVED_CONTEXT_LENGTH, expiresAtMs: FIXED_NOW_MS + ms, isIndefiniteLease: false, runner: "mlx" });`,
      `for (const mode of ["abort", "dispose", "replace"]) {`,
      `  for (let tick = 0; tick <= 16; tick += 1) {`,
      `    let psReads = 0; let trigger;`,
      `    const owner = createSessionOwner();`,
      `    const check = createReadinessCheck({ now: () => FIXED_NOW_MS, ollama: {`,
      `      installed: async () => ({ ok: true, value: createInstalledObservation() }),`,
      `      configuration: async () => ({ ok: true, value: createConfigurationObservation() }),`,
      `      acquire: async () => ({ ok: true, value: createAcquireObservation() }),`,
      `      residents: async () => { psReads += 1; const ms = psReads <= 6 ? 1200000 : 300000; if (psReads === 8) { let c = Promise.resolve(); for (let i = 0; i < tick; i += 1) { c = c.then(() => {}); } c.then(() => trigger()); } return { ok: true, value: createResidentsObservation({ target: target(ms) }) }; },`,
      `    }});`,
      `    const session = createSession({ owner, publish: () => {}, check });`,
      `    const aux = {}; await session.start(); await session.beforeAttempt(); await session.beforeAttempt({ reservationToken: aux });`,
      `    const ac = new AbortController();`,
      `    trigger = () => { if (mode === "abort") ac.abort(new Error("handover cancel")); else if (mode === "dispose") void session.dispose(); else createSession({ owner, publish: () => {}, check }); };`,
      `    let caught = false;`,
      `    try { await session.complete({ verifiedInput: 321, signal: ac.signal }); } catch { caught = true; }`,
      `    if (!caught) { throw new Error("Expected rejection for " + mode + " tick " + tick); }`,
      `    await new Promise((r) => setTimeout(r, 15));`,
      `    await session.dispose();`,
      `  }`,
      `}`,
      `if (unhandled.length > 0) { console.error("UNHANDLED:" + JSON.stringify(unhandled)); process.exit(2); }`,
      `console.log("HANDOVER_OK");`,
    ].join("\n");
  }

  it("produces zero unhandled rejections on caller abort, dispose, or replacement during parked waiter handover", async () => {
    const execFileAsync = promisify(execFile);
    const sessionUrl = pathToFileURL(
      new URL("./session.ts", import.meta.url).pathname,
    ).href;
    const obsUrl = pathToFileURL(
      new URL("../__tests__/observations.ts", import.meta.url).pathname,
    ).href;
    const script = _buildWaiterHandoverProbeScript({ sessionUrl, obsUrl });
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 15_000 },
    );
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe("HANDOVER_OK");
  });
});
