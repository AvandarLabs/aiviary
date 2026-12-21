import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXED_NOW_MS } from "../../__tests__/observations.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../session.ts";
import { createControlledPolicySession } from "./sessionPolicyHelpers.ts";
import {
  createDeferred,
  flushMicrotasks,
  healthyResult,
  noop,
} from "./sessionTestHelpers.ts";

describe("createSession overlapping cancellation and logical hold boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a waiting completion cleanly and releases its reservation without blocking sibling renewal", async () => {
    const harness = createControlledPolicySession({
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
    await flushMicrotasks();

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
    const harness = createControlledPolicySession({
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
    const harness = createControlledPolicySession({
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
    const harness = createControlledPolicySession({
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
    const gate = createDeferred<ReadinessResult>();
    const session = createSession({
      owner: createSessionOwner(),
      publish: noop,
      check: (request) => {
        return request.phase === "complete"
          ? gate.promise
          : Promise.resolve(healthyResult());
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

    gate.resolve(healthyResult());
    expect((await session.complete({ reservationToken: tokenB })).ok).toBe(
      true,
    );
    expect(vi.getTimerCount()).toBe(1);
    await session.dispose();
  });
});
