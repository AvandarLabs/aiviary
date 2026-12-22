import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asExtensionContext,
  createGuardTestContext,
} from "../../../bindGuards/__tests__/bindGuardsTestHelpers.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
} from "../../../bindGuards/bindGuards.types.ts";
import { createRun } from "../../../bindGuards/createRun/createRun.ts";
import type { Pass } from "../../runChecks/runChecks.ts";
import {
  createCompletionState,
  invalidateCompletionForTurnStart,
  onBeforeSettle,
  recordAssistantStopReason,
} from "../completionHelpers.ts";
import {
  DIGEST_A,
  createDeferred,
  makeBeforeSettleEvent,
  makeCheckResult,
  makeCompletePass,
  recordTurnStarts,
  recordUnchangedToolTurns,
} from "./completionTestHelpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("evidence completion shared guard budget enforcement", () => {
  it("allows turn 99 repair and turn 100 green pass, but refuses turn 101 via turn-limit stop", async () => {
    const ctxHandle = createGuardTestContext({ mode: "print" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 10_000;
      },
    });
    recordTurnStarts({ run: run, count: MAX_RUN_TURNS - 1 });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });

    const turn99Reply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(turn99Reply?.continue).toBe(true);
    expect(state.repairs).toBe(1);
    expect(run.getStopReason()).toBeUndefined();

    // Advance to turn 100: green must still pass cleanly.
    run.recordTurnStart();
    expect(run.getTurns()).toBe(MAX_RUN_TURNS);
    invalidateCompletionForTurnStart(state);
    recordAssistantStopReason({ state, stopReason: "stop" });
    const turn100Green = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 0, tail: "ok" })],
        });
      },
    });
    expect(turn100Green).toBeUndefined();
    expect(run.getStopReason()).toBeUndefined();
    expect(ctxHandle.abort).not.toHaveBeenCalled();
    expect(state.candidate).toMatchObject({ attempt: 2, digest: DIGEST_A });

    // On turn 100 with red remaining, stop via turn-limit before turn 101.
    const redCtxHandle = createGuardTestContext({ mode: "print" });
    const redCtx = asExtensionContext(redCtxHandle.ctx);
    const redRun = createRun({
      ctx: redCtx,
      now: () => {
        return 10_000;
      },
    });
    recordTurnStarts({ run: redRun, count: MAX_RUN_TURNS });
    const redState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
      repairs: 1,
    });
    const turn100Red = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: redCtx,
      run: redRun,
      state: redState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(turn100Red).toBeUndefined();
    expect(redRun.getStopReason()).toBe("turn-limit");
    expect(redCtxHandle.abort).toHaveBeenCalledTimes(1);
    expect(redState.repairs).toBe(1);
    expect(redState.candidate).toBeUndefined();
    expect(redState.terminalFailure).toBeUndefined();

    // Exhausted repairs on turn 100 keep terminal failure without stop.
    const exhaustedCtxHandle = createGuardTestContext({ mode: "print" });
    const exhaustedCtx = asExtensionContext(exhaustedCtxHandle.ctx);
    const exhaustedRun = createRun({
      ctx: exhaustedCtx,
      now: () => {
        return 10_000;
      },
    });
    recordTurnStarts({ run: exhaustedRun, count: MAX_RUN_TURNS });
    const exhaustedState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
      attempts: 2,
      repairs: 2,
    });
    const turn100Exhausted = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: exhaustedCtx,
      run: exhaustedRun,
      state: exhaustedState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 2, tail: "red" })],
        });
      },
    });
    expect(turn100Exhausted).toBeUndefined();
    expect(exhaustedRun.getStopReason()).toBeUndefined();
    expect(exhaustedState.terminalFailure).toMatchObject({
      kind: "failed",
      attempt: 3,
    });
  });

  it("allows 19 unchanged tool turns to continue and stops at 20 unchanged tool turns", async () => {
    const okCtxHandle = createGuardTestContext({ mode: "rpc" });
    const okCtx = asExtensionContext(okCtxHandle.ctx);
    const okRun = createRun({
      ctx: okCtx,
      now: () => {
        return 10_000;
      },
    });
    recordUnchangedToolTurns({ run: okRun, count: MAX_UNCHANGED_TURNS - 1 });
    const okState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const okReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: okCtx,
      run: okRun,
      state: okState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(okReply?.continue).toBe(true);
    expect(okState.repairs).toBe(1);
    expect(okRun.getStopReason()).toBeUndefined();

    const blockedCtxHandle = createGuardTestContext({ mode: "rpc" });
    const blockedCtx = asExtensionContext(blockedCtxHandle.ctx);
    const blockedRun = createRun({
      ctx: blockedCtx,
      now: () => {
        return 10_000;
      },
    });
    recordUnchangedToolTurns({ run: blockedRun, count: MAX_UNCHANGED_TURNS });
    const blockedState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const blockedReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: blockedCtx,
      run: blockedRun,
      state: blockedState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(blockedReply).toBeUndefined();
    expect(blockedRun.getStopReason()).toBe("unchanged-turns");
    expect(blockedCtxHandle.abort).toHaveBeenCalledTimes(1);
    expect(blockedState.repairs).toBe(0);
    expect(blockedState.terminalFailure).toBeUndefined();
  });

  it("enforces exact 3,599,999 ms allowed vs 3,600,000 ms wall-time stop before and during checks with fake timers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00.000Z"));
    const now = (): number => {
      return Date.now();
    };

    // 3,599,999 ms allows continuation.
    const edgeCtxHandle = createGuardTestContext({ mode: "json" });
    const edgeCtx = asExtensionContext(edgeCtxHandle.ctx);
    const edgeRun = createRun({ ctx: edgeCtx, now });
    const edgeState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    vi.advanceTimersByTime(WALL_BUDGET_MS - 1);
    const edgeReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: edgeCtx,
      run: edgeRun,
      state: edgeState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(edgeReply?.continue).toBe(true);
    expect(edgeState.repairs).toBe(1);
    expect(edgeRun.getStopReason()).toBeUndefined();

    // Advancing 1 ms before checking stops immediately with zero calls.
    vi.advanceTimersByTime(1);
    const skippedCheck = vi.fn<(attempt: number) => Promise<Pass>>();
    const expiredBefore = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: edgeCtx,
      run: edgeRun,
      state: edgeState,
      isCurrent: () => {
        return true;
      },
      check: skippedCheck,
    });
    expect(expiredBefore).toBeUndefined();
    expect(skippedCheck).not.toHaveBeenCalled();
    expect(edgeRun.getStopReason()).toBe("wall-time");

    // Wall-time expiry mid-pass defeats green and breaks budget ties.
    const midCtxHandle = createGuardTestContext({ mode: "json" });
    const midCtx = asExtensionContext(midCtxHandle.ctx);
    const midRun = createRun({ ctx: midCtx, now });
    recordTurnStarts({ run: midRun, count: MAX_RUN_TURNS });
    recordUnchangedToolTurns({ run: midRun, count: MAX_UNCHANGED_TURNS });
    const midState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    vi.advanceTimersByTime(WALL_BUDGET_MS - 1);
    const deferred = createDeferred<Pass>();
    const pendingGreen = onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: midCtx,
      run: midRun,
      state: midState,
      isCurrent: () => {
        return true;
      },
      check: () => {
        return deferred.promise;
      },
    });
    vi.advanceTimersByTime(1);
    deferred.resolve(
      makeCompletePass({
        attempt: 1,
        results: [makeCheckResult({ id: "unit", exitCode: 0, tail: "ok" })],
      }),
    );
    expect(await pendingGreen).toBeUndefined();
    expect(midRun.getStopReason()).toBe("wall-time");
    expect(midState.candidate).toBeUndefined();
    expect(midState.repairs).toBe(0);

    // Turn-limit wins over unchanged-turns when wall time remains positive.
    const tieCtxHandle = createGuardTestContext({ mode: "json" });
    const tieCtx = asExtensionContext(tieCtxHandle.ctx);
    const tieRun = createRun({ ctx: tieCtx, now });
    recordTurnStarts({ run: tieRun, count: MAX_RUN_TURNS });
    recordUnchangedToolTurns({ run: tieRun, count: MAX_UNCHANGED_TURNS });
    const tieState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const tieReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx: tieCtx,
      run: tieRun,
      state: tieState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        });
      },
    });
    expect(tieReply).toBeUndefined();
    expect(tieRun.getStopReason()).toBe("turn-limit");
    expect(tieState.repairs).toBe(0);
  });
});
