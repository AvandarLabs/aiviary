import { describe, expect, it, vi } from "vitest";
import {
  asExtensionContext,
  createGuardTestContext,
} from "../../../bindGuards/__tests__/bindGuardsTestHelpers.ts";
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
  DIGEST_B,
  createDeferred,
  makeBeforeSettleEvent,
  makeCheckResult,
  makeCompletePass,
} from "./completionTestHelpers.ts";

describe("evidence completion mid-pass queue deferral and repair caps", () => {
  it("queue arrives mid-pass during red result discards deferral without spending a repair", async () => {
    const ctxHandle = createGuardTestContext({ mode: "rpc" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 1_000;
      },
    });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const deferred = createDeferred<Pass>();
    const check = vi.fn<(attempt: number) => Promise<Pass>>((attempt) => {
      if (attempt === 1) {
        return deferred.promise;
      }
      return Promise.resolve(
        makeCompletePass({
          attempt,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        }),
      );
    });

    const pendingReply = onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    expect(check).toHaveBeenCalledWith(1);
    ctxHandle.setPendingMessages(true);
    deferred.resolve(
      makeCompletePass({
        attempt: 1,
        results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
      }),
    );

    const deferredReply = await pendingReply;
    expect(deferredReply).toBeUndefined();
    expect(state.attempts).toBe(1);
    expect(state.repairs).toBe(0);
    expect(state.candidate).toBeUndefined();
    expect(state.terminalFailure).toBeUndefined();

    // After queued work completes, both repairs remain for attempts 2..4.
    ctxHandle.setPendingMessages(false);
    invalidateCompletionForTurnStart(state);
    recordAssistantStopReason({ state, stopReason: "stop" });
    const second = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    const third = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    const fourth = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });

    expect([second?.continue, third?.continue, fourth?.continue]).toEqual([
      true,
      true,
      undefined,
    ]);
    expect(state.attempts).toBe(4);
    expect(state.repairs).toBe(2);
    expect(state.terminalFailure).toMatchObject({ kind: "failed", attempt: 4 });
  });

  it("queue arrives mid-pass during green result discards provisional candidate and rechecks after queued work", async () => {
    const ctxHandle = createGuardTestContext({ mode: "rpc" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 1_000;
      },
    });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const deferred = createDeferred<Pass>();
    const check = vi.fn<(attempt: number) => Promise<Pass>>((attempt) => {
      if (attempt === 1) {
        return deferred.promise;
      }
      return Promise.resolve(
        makeCompletePass({
          attempt,
          digest: DIGEST_B,
          results: [
            makeCheckResult({
              id: "unit",
              exitCode: 0,
              digest: DIGEST_B,
              tail: "ok",
            }),
          ],
        }),
      );
    });

    const pendingReply = onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    ctxHandle.setPendingMessages(true);
    deferred.resolve(
      makeCompletePass({
        attempt: 1,
        results: [makeCheckResult({ id: "unit", exitCode: 0, tail: "ok" })],
      }),
    );

    const firstReply = await pendingReply;
    expect(firstReply).toBeUndefined();
    expect(state.attempts).toBe(1);
    expect(state.repairs).toBe(0);
    expect(state.candidate).toBeUndefined();
    expect(state.terminalFailure).toBeUndefined();

    ctxHandle.setPendingMessages(false);
    const secondReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    expect(secondReply).toBeUndefined();
    expect(state.attempts).toBe(2);
    expect(state.repairs).toBe(0);
    expect(state.candidate).toMatchObject({ attempt: 2, digest: DIGEST_B });
  });

  it("yields [true, true, undefined] for three stable reds, keeps last failure, and never replenishes repairs on extra user turns", async () => {
    const ctxHandle = createGuardTestContext({ mode: "print" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 5_000;
      },
    });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const check = vi.fn<(attempt: number) => Promise<Pass>>(async (attempt) => {
      return makeCompletePass({
        attempt,
        results: [
          makeCheckResult({ id: "ok", exitCode: 0, tail: "pass" }),
          makeCheckResult({
            id: "unit",
            exitCode: attempt,
            tail: `fail-${attempt}`,
          }),
        ],
      });
    });

    const replies: Array<boolean | undefined> = [];
    for (let index = 0; index < 3; index += 1) {
      const reply = await onBeforeSettle({
        event: makeBeforeSettleEvent(),
        ctx,
        run,
        state,
        isCurrent: () => {
          return true;
        },
        check,
      });
      replies.push(reply?.continue);
    }

    expect(replies).toEqual([true, true, undefined]);
    expect(state.attempts).toBe(3);
    expect(state.repairs).toBe(2);
    expect(state.candidate).toBeUndefined();
    expect(state.terminalFailure).toMatchObject({
      kind: "failed",
      attempt: 3,
      digest: DIGEST_A,
    });
    if (state.terminalFailure?.kind === "failed") {
      expect(
        state.terminalFailure.failures.map((item) => {
          return item.exitCode;
        }),
      ).toEqual([3]);
    }

    // Extra user turn adds an attempt but never replenishes repairs.
    invalidateCompletionForTurnStart(state);
    expect(state.candidate).toBeUndefined();
    expect(state.terminalFailure).toBeUndefined();
    expect(state.lastAssistantStopReason).toBeUndefined();
    recordAssistantStopReason({ state, stopReason: "stop" });
    const extraRed = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    expect(extraRed).toBeUndefined();
    expect(state.attempts).toBe(4);
    expect(state.repairs).toBe(2);
    expect(state.terminalFailure).toMatchObject({ kind: "failed", attempt: 4 });
  });

  it("recovers on attempt 3 and invalidates provisional green on turn_start", async () => {
    const ctxHandle = createGuardTestContext({ mode: "rpc" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 1_000;
      },
    });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const check = vi.fn<(attempt: number) => Promise<Pass>>(async (attempt) => {
      const exitCode = attempt < 3 ? 1 : 0;
      return makeCompletePass({
        attempt,
        results: [
          makeCheckResult({
            id: "unit",
            exitCode,
            tail: exitCode === 0 ? "green" : `red-${attempt}`,
          }),
        ],
      });
    });

    const first = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    const second = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });
    const third = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      check,
    });

    expect([first?.continue, second?.continue, third?.continue]).toEqual([
      true,
      true,
      undefined,
    ]);
    expect(state.attempts).toBe(3);
    expect(state.repairs).toBe(2);
    expect(state.candidate).toMatchObject({ attempt: 3, digest: DIGEST_A });
    expect(state.terminalFailure).toBeUndefined();

    invalidateCompletionForTurnStart(state);
    expect(state.candidate).toBeUndefined();
    expect(state.lastAssistantStopReason).toBeUndefined();
    expect(state.attempts).toBe(3);
    expect(state.repairs).toBe(2);
  });
});
