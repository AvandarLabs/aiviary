import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import {
  SESSION_IDLE_HEARTBEAT_MS,
  createSession,
  createSessionOwner,
} from "../session.ts";
import type { ChildReadinessPhase } from "../session.ts";
import { createControlledPolicySession } from "./sessionPolicyHelpers.ts";
import { flushMicrotasks, healthyResult, noop } from "./sessionTestHelpers.ts";

describe("createSession overlapping stream renewals and deferred waiters", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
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
        publish: noop,
        check: (request) => {
          checks.push({ phase: request.phase, allowRenew: request.allowRenew });
          return Promise.resolve(healthyResult());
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
      publish: noop,
      check: (request) => {
        checks.push({ phase: request.phase, allowRenew: request.allowRenew });
        return Promise.resolve(healthyResult());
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
    await flushMicrotasks();
    expect(session.getSnapshot().isGenerating).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(checks.at(-1)).toEqual({ phase: "complete", allowRenew: true });
    await session.dispose();
  });

  it.each([
    ["primary-then-aux", "primary"],
    ["aux-then-primary", "aux"],
  ] as const)(
    "fails the first overlapping completion immediately on resident loss without publishing verified input (%s)",
    async (_label, firstRole) => {
      const harness = createControlledPolicySession();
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

  it("rechecks residency when completing while a second admission is pending", async () => {
    const harness = createControlledPolicySession();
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
    const harness = createControlledPolicySession({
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
    await flushMicrotasks();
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
    const harness = createControlledPolicySession({ isIndefinite: true });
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
    await flushMicrotasks();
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
    const harness = createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    await harness.session.beforeAttempt({ reservationToken: auxToken });

    const firstPending = harness.session.complete({ verifiedInput: 321 });
    await flushMicrotasks();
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
    const harness = createControlledPolicySession({
      initialLeaseMs: 20 * 60_000,
    });
    const auxToken = {};
    await harness.session.start();
    await harness.session.beforeAttempt();
    harness.setRemainingMs(5 * 60_000);
    await harness.session.beforeAttempt({ reservationToken: auxToken });

    const firstPending = harness.session.complete({ verifiedInput: 321 });
    await flushMicrotasks();
    harness.setFailAcquire(true);
    harness.session.cancelAttempt(auxToken);

    const firstOutcome = await firstPending;
    expect(firstOutcome.ok).toBe(false);
    expect(harness.session.isBlocked()).toBe(true);
    expect(harness.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await harness.session.dispose();
  });
});
