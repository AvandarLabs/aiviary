import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIXED_NOW_MS,
  OBSERVED_INSTALLED_SIZE,
} from "../../__tests__/observations.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { MAGPIE_RUNTIME_STATUS_KEY, buildStatus } from "../buildStatus.ts";
import {
  SESSION_IDLE_HEARTBEAT_MS,
  createDefaultSessionClock,
  createSession,
  createSessionOwner,
} from "../session.ts";
import type { ChildReadinessPhase, SessionClock } from "../session.ts";
import {
  GIB,
  RENEWED_SIZE_BYTES,
  createDeferred,
  createSpyClock,
  flushMicrotasks,
  healthyResult,
  noop,
} from "./sessionTestHelpers.ts";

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

describe("createSession lifecycle and serialization", () => {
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
    const spyClock = createSpyClock();
    const startDeferred = createDeferred<ReadinessResult>();
    const idleDeferred = createDeferred<ReadinessResult>();
    const requestDeferred = createDeferred<ReadinessResult>();
    const completeDeferred = createDeferred<ReadinessResult>();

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
    startDeferred.resolve(healthyResult());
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
      healthyResult({
        size: RENEWED_SIZE_BYTES,
        sizeVram: RENEWED_SIZE_BYTES,
        acquired: true,
      }),
    );
    await flushMicrotasks();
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
      healthyResult({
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
      healthyResult({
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
    const renewal = createDeferred<ReadinessResult>();
    const healthy = healthyResult({ acquired: true });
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
        return { unref: noop };
      },
      clearTimeout: noop,
    };
    const firstComplete = createDeferred<ReadinessResult>();
    const session = createSession({
      owner,
      clock: customClock,
      publish: noop,
      check: (request) => {
        checkLog.push(request.phase);
        if (request.phase === "complete") {
          return firstComplete.promise;
        }
        return Promise.resolve(healthyResult());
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
    firstComplete.resolve(healthyResult());
    await completing;
    await flushMicrotasks();

    expect(checkLog).toEqual(["start", "complete"]);
    await session.dispose();
  });

  it("preserves a new turn reservation when beforeAttempt queues behind prior complete", async () => {
    const owner = createSessionOwner();
    const completeDeferred = createDeferred<ReadinessResult>();
    const requestDeferred = createDeferred<ReadinessResult>();
    let requestCount = 0;

    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        if (request.phase === "complete") {
          return completeDeferred.promise;
        }
        if (request.phase === "request") {
          requestCount += 1;
          return requestCount === 2
            ? requestDeferred.promise
            : Promise.resolve(healthyResult());
        }
        return Promise.resolve(healthyResult());
      },
    });

    await session.start();
    await session.beforeAttempt();
    const finishingTurn1 = session.complete();
    const startingTurn2 = session.beforeAttempt();

    completeDeferred.resolve(healthyResult());
    await finishingTurn1;
    // Turn 2's generation reservation must stay active after Turn 1 completes.
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    requestDeferred.resolve(healthyResult());
    await startingTurn2;
    expect(session.getSnapshot().isGenerating).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("omits unused wall-clock now() from the default session timer clock", () => {
    const clock = createDefaultSessionClock();
    expect("now" in clock).toBe(false);
  });
});
