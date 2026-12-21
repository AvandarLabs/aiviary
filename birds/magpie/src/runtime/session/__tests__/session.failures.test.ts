import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../session.ts";
import type { ChildReadinessPhase, SessionFailure } from "../session.ts";
import {
  awaitDeferredWithAbort,
  createDeferred,
  failureResult,
  flushMicrotasks,
  healthyResult,
  noop,
} from "./sessionTestHelpers.ts";

describe("createSession cancellation, idle failures, and reentrant latching", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("propagates caller cancellation during every await without latching failure or losing timers", async () => {
    const owner = createSessionOwner();
    const failures: SessionFailure[] = [];
    const published: Array<string | undefined> = [];
    const startDeferred = createDeferred<ReadinessResult>();
    const idleDeferred = createDeferred<ReadinessResult>();
    const requestDeferred = createDeferred<ReadinessResult>();
    const completeDeferred = createDeferred<ReadinessResult>();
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
            ? awaitDeferredWithAbort({
                deferred: startDeferred,
                signal: request.signal,
              })
            : Promise.resolve(healthyResult());
        }
        if (request.phase === "idle") {
          return idleDeferred.promise;
        }
        if (request.phase === "request") {
          return awaitDeferredWithAbort({
            deferred: requestDeferred,
            signal: request.signal,
          });
        }
        return awaitDeferredWithAbort({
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
    idleDeferred.resolve(healthyResult());
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(1);

    // 3. Caller abort during request check itself.
    const requestAbort = new AbortController();
    const activeAttempt = session.beforeAttempt(requestAbort.signal);
    const requestCancelError = new Error("caller aborted request");
    requestAbort.abort(requestCancelError);
    await expect(activeAttempt).rejects.toBe(requestCancelError);
    await flushMicrotasks();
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
    await flushMicrotasks();
    expect(failures).toEqual([]);
    expect(published.at(-1)).not.toContain("7777");
    session.cancelAttempt();
    expect(vi.getTimerCount()).toBe(1);

    await session.dispose();
  });

  it("latches idle failure synchronously, retains unexpected rejections, and blocks queued work", async () => {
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
          return Promise.resolve(failureResult({ code: "expired-lease" }));
        }
        return Promise.resolve(healthyResult());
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
    const deferredRequest = createDeferred<ReadinessResult>();
    const session2 = createSession({
      owner: owner2,
      publish: noop,
      onFailure: (failure) => {
        failures2.push(failure);
      },
      check: (request) => {
        checkLog2.push(request.phase);
        if (request.phase === "request") {
          return deferredRequest.promise;
        }
        return Promise.resolve(healthyResult());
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

  it("serializes repeated startup calls and preserves only the first failure on reentrant failures", async () => {
    const owner = createSessionOwner();
    const firstStartDeferred = createDeferred<ReadinessResult>();
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;

    const session = createSession({
      owner,
      publish: noop,
      check: async () => {
        calls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (calls === 1) {
            return await firstStartDeferred.promise;
          }
          return healthyResult();
        } finally {
          inFlight -= 1;
        }
      },
    });

    const startOne = session.start();
    const startTwo = session.start();
    expect(inFlight).toBe(1);
    firstStartDeferred.resolve(healthyResult());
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
    const failStartDeferred = createDeferred<ReadinessResult>();
    const failStartFailures: SessionFailure[] = [];
    let failStartCalls = 0;
    const failStartSession = createSession({
      owner: failStartOwner,
      publish: noop,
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
    failStartDeferred.resolve(failureResult({ code: "absent-during-session" }));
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
        return Promise.resolve(healthyResult());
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
});
