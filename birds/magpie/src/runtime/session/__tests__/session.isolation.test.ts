import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../session.ts";
import type {
  ChildReadinessPhase,
  SessionCheckRequest,
  SessionFailure,
} from "../session.ts";
import {
  createDeferred,
  flushMicrotasks,
  healthyResult,
  noop,
} from "./sessionTestHelpers.ts";

describe("createSession replacement, disposal, and ownership isolation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("isolates two sessions in one process across clean replacement, interrupted shutdown, stale rejections, and latched failures", async () => {
    const owner = createSessionOwner();
    const published1: Array<string | undefined> = [];
    const published2: Array<string | undefined> = [];
    const failures: SessionFailure[] = [];
    const staleIdleDeferred = createDeferred<ReadinessResult>();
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
        return Promise.resolve(healthyResult());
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
        return Promise.resolve(healthyResult());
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
    await flushMicrotasks();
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
        return Promise.resolve(healthyResult());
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
    const pendingStart = createDeferred<ReadinessResult>();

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
    pendingStart.resolve(healthyResult());
    await flushMicrotasks();
    expect(published).toHaveLength(publishCountAfterDispose);
    expect(owner.getFailure()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    // Dispose during open beforeAttempt and open complete clears cleanly too.
    const pendingRequest = createDeferred<ReadinessResult>();
    const pendingComplete = createDeferred<ReadinessResult>();
    const session2 = createSession({
      owner,
      publish: noop,
      check: (request) => {
        if (request.phase === "request") {
          return pendingRequest.promise;
        }
        return Promise.resolve(healthyResult());
      },
    });
    await session2.start();
    const openAttempt = session2.beforeAttempt();
    await session2.dispose();
    await expect(openAttempt).rejects.toThrow();
    pendingRequest.resolve(healthyResult());
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(0);

    const session3 = createSession({
      owner,
      publish: noop,
      check: (request) => {
        if (request.phase === "complete") {
          return pendingComplete.promise;
        }
        return Promise.resolve(healthyResult());
      },
    });
    await session3.start();
    await session3.beforeAttempt();
    const openComplete = session3.complete({ verifiedInput: 1234 });
    await session3.dispose();
    await expect(openComplete).rejects.toThrow();
    pendingComplete.resolve(healthyResult());
    await flushMicrotasks();
    expect(owner.getFailure()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns rejected Promises instead of throwing sync on pre-aborted signals and disposed or replaced sessions", async () => {
    const owner = createSessionOwner();
    const checkCalls: ChildReadinessPhase[] = [];
    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        checkCalls.push(request.phase);
        return Promise.resolve(healthyResult());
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
      publish: noop,
      check: () => {
        return Promise.resolve(healthyResult());
      },
    });
    await sessionA.start();
    const sessionB = createSession({
      owner,
      publish: noop,
      check: () => {
        return Promise.resolve(healthyResult());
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

  it("does not clear a replacement footer if an abort listener claims ownership during dispose", async () => {
    const owner = createSessionOwner();
    const sharedFooter: Array<string | undefined> = [];
    const session1 = createSession({
      owner,
      publish: (status) => {
        sharedFooter.push(status);
      },
      check: () => {
        return Promise.resolve(healthyResult());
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
            return Promise.resolve(healthyResult());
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
});
