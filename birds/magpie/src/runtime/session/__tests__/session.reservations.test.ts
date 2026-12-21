import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../session.ts";
import type { ChildReadinessPhase, SessionFailure } from "../session.ts";
import {
  awaitDeferredWithAbort,
  createDeferred,
  flushMicrotasks,
  healthyResult,
  noop,
} from "./sessionTestHelpers.ts";

describe("createSession attempt reservations and synchronous aborts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps generation reserved when overlapping beforeAttempt aborts or cancelAttempt races pending beforeAttempt", async () => {
    const owner = createSessionOwner();
    const request1 = createDeferred<ReadinessResult>();
    const request2 = createDeferred<ReadinessResult>();
    const request3 = createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];
    let requestCalls = 0;

    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "request") {
          requestCalls += 1;
          if (requestCalls === 1) {
            return awaitDeferredWithAbort({
              deferred: request1,
              signal: request.signal,
            });
          }
          if (requestCalls === 2) {
            return request2.promise;
          }
          return request3.promise;
        }
        return Promise.resolve(healthyResult());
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

    request2.resolve(healthyResult());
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

    request3.resolve(healthyResult());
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
    const neverResolving = createDeferred<ReadinessResult>();
    const owner2 = createSessionOwner();
    const session2 = createSession({
      owner: owner2,
      publish: noop,
      check: (request) => {
        if (request.phase === "request") {
          return awaitDeferredWithAbort({
            deferred: neverResolving,
            signal: request.signal,
          });
        }
        return Promise.resolve(healthyResult());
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
    await flushMicrotasks();
    expect(session2.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    await session2.dispose();
  });

  it("settles immediately when abort fires synchronously inside check or publish before listener attachment", async () => {
    // 1. Synchronous caller abort inside check with a never-settling promise.
    const owner1 = createSessionOwner();
    const abortInsideCheck = new AbortController();
    const checkAbortErr = new Error("aborted synchronously inside check");
    const stuckDeferred = createDeferred<ReadinessResult>();
    const session1 = createSession({
      owner: owner1,
      publish: noop,
      check: (request) => {
        if (request.phase === "request") {
          abortInsideCheck.abort(checkAbortErr);
          return stuckDeferred.promise;
        }
        return Promise.resolve(healthyResult());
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
    const stuckStart = createDeferred<ReadinessResult>();
    holder2.session = createSession({
      owner: owner2,
      publish: noop,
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
    const stuckFail = createDeferred<ReadinessResult>();
    holder3.session = createSession({
      owner: owner3,
      publish: noop,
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
        return Promise.resolve(healthyResult());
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

  it("keeps Turn 2 reserveAttempt intact when an aborted complete unwinds behind a retried complete", async () => {
    const owner = createSessionOwner();
    const complete1Deferred = createDeferred<ReadinessResult>();
    const complete2Deferred = createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];
    let completeCalls = 0;

    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "complete") {
          completeCalls += 1;
          return completeCalls === 1
            ? complete1Deferred.promise
            : complete2Deferred.promise;
        }
        return Promise.resolve(healthyResult());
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
    await flushMicrotasks();
    expect(completeCalls).toBe(2);

    // 3. Turn 2 reserves while retried complete #2 is still in flight.
    expect(session.reserveAttempt()).toBe(true);

    // 4. Retried complete #2 finishes; Turn 2 must stay reserved with 0 timers.
    complete2Deferred.resolve(healthyResult());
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
    const complete1Deferred = createDeferred<ReadinessResult>();
    const phases: ChildReadinessPhase[] = [];

    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        phases.push(request.phase);
        if (request.phase === "complete") {
          return complete1Deferred.promise;
        }
        return Promise.resolve(healthyResult());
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
    complete1Deferred.resolve(healthyResult());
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
});
