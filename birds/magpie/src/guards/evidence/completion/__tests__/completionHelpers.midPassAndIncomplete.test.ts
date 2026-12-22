import { describe, expect, it } from "vitest";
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
} from "../completionHelpers.ts";
import {
  DIGEST_A,
  createDeferred,
  makeBeforeSettleEvent,
  makeCheckResult,
  makeCompletePass,
} from "./completionTestHelpers.ts";

describe("evidence completion mid-pass disruptions and incomplete passes", () => {
  it("keeps incomplete executions, thrown checks, and malformed passes unverified with zero repairs", async () => {
    const ctxHandle = createGuardTestContext({ mode: "print" });
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 1_000;
      },
    });

    const incompleteState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const incompleteReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state: incompleteState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return {
          complete: false,
          phase: "completion",
          attempt,
          failureKind: "spill-lost",
          reason: "Check output spill could not be retained.",
          results: [],
        };
      },
    });
    expect(incompleteReply).toBeUndefined();
    expect(incompleteState.repairs).toBe(0);
    expect(incompleteState.candidate).toBeUndefined();
    expect(incompleteState.terminalFailure).toMatchObject({
      kind: "incomplete",
      attempt: 1,
      failureKind: "spill-lost",
    });

    const thrownState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const thrownReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state: thrownState,
      isCurrent: () => {
        return true;
      },
      check: async () => {
        throw new Error("boom");
      },
    });
    expect(thrownReply).toBeUndefined();
    expect(thrownState.repairs).toBe(0);
    expect(thrownState.candidate).toBeUndefined();
    expect(thrownState.terminalFailure).toMatchObject({
      kind: "incomplete",
      attempt: 1,
      failureKind: "execution-error",
    });

    const malformedState = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const malformedReply = await onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state: malformedState,
      isCurrent: () => {
        return true;
      },
      check: async (attempt) => {
        return {
          complete: true,
          phase: "completion",
          attempt,
          digest: DIGEST_A,
          results: [
            makeCheckResult({
              id: "unit",
              exitCode: 0,
              spill: { status: "lost" },
            }),
          ],
        };
      },
    });
    expect(malformedReply).toBeUndefined();
    expect(malformedState.repairs).toBe(0);
    expect(malformedState.candidate).toBeUndefined();
    expect(malformedState.terminalFailure).toMatchObject({
      kind: "incomplete",
      attempt: 1,
      failureKind: "spill-lost",
    });
  });

  it("discards results when ownership, health, cancellation, or turn invalidation changes mid-pass", async () => {
    const abortController = new AbortController();
    const ctxHandle = createGuardTestContext();
    const ctx = asExtensionContext(ctxHandle.ctx);
    const run = createRun({
      ctx,
      now: () => {
        return 0;
      },
    });
    const state = createCompletionState({
      baselineComplete: true,
      lastAssistantStopReason: "stop",
    });
    const deferred = createDeferred<Pass>();
    const pending = onBeforeSettle({
      event: makeBeforeSettleEvent(),
      ctx,
      run,
      state,
      isCurrent: () => {
        return true;
      },
      signal: abortController.signal,
      check: () => {
        return deferred.promise;
      },
    });
    const drained = run.waitForInFlight();
    let isDrained = false;
    void drained.then(() => {
      isDrained = true;
    });
    await Promise.resolve();
    expect(isDrained).toBe(false);

    abortController.abort();
    deferred.resolve(
      makeCompletePass({
        attempt: 1,
        results: [makeCheckResult({ id: "unit", exitCode: 0, tail: "ok" })],
      }),
    );
    expect(await pending).toBeUndefined();
    await drained;
    expect(isDrained).toBe(true);
    expect(state.candidate).toBeUndefined();
    expect(state.repairs).toBe(0);

    // Mid-pass ownership, health, stop, and turn_start changes discard results.
    const midPassDisruptions: Array<{
      label: string;
      disrupt: (controls: {
        setCurrent: (value: boolean) => void;
        setHealthy: (value: boolean) => void;
        run: ReturnType<typeof createRun>;
        state: ReturnType<typeof createCompletionState>;
      }) => void;
    }> = [
      {
        label: "ownership lost",
        disrupt: ({ setCurrent }) => {
          setCurrent(false);
        },
      },
      {
        label: "runtime unhealthy",
        disrupt: ({ setHealthy }) => {
          setHealthy(false);
        },
      },
      {
        label: "external guard stop",
        disrupt: ({ run: targetRun }) => {
          targetRun.stop("tool-repetition");
        },
      },
      {
        label: "reentrant turn_start",
        disrupt: ({ state: targetState }) => {
          invalidateCompletionForTurnStart(targetState);
        },
      },
    ];

    for (const scenario of midPassDisruptions) {
      let current = true;
      let healthy = true;
      const caseCtxHandle = createGuardTestContext();
      const caseCtx = asExtensionContext(caseCtxHandle.ctx);
      const caseRun = createRun({
        ctx: caseCtx,
        now: () => {
          return 0;
        },
      });
      const caseState = createCompletionState({
        baselineComplete: true,
        lastAssistantStopReason: "stop",
      });
      const caseDeferred = createDeferred<Pass>();
      const pendingCase = onBeforeSettle({
        event: makeBeforeSettleEvent(),
        ctx: caseCtx,
        run: caseRun,
        state: caseState,
        isCurrent: () => {
          return current;
        },
        isHealthy: () => {
          return healthy;
        },
        check: () => {
          return caseDeferred.promise;
        },
      });
      scenario.disrupt({
        setCurrent: (value) => {
          current = value;
        },
        setHealthy: (value) => {
          healthy = value;
        },
        run: caseRun,
        state: caseState,
      });
      caseDeferred.resolve(
        makeCompletePass({
          attempt: 1,
          results: [makeCheckResult({ id: "unit", exitCode: 1, tail: "red" })],
        }),
      );
      expect(await pendingCase, scenario.label).toBeUndefined();
      expect(caseState.repairs, scenario.label).toBe(0);
      expect(caseState.candidate, scenario.label).toBeUndefined();
      expect(caseState.terminalFailure, scenario.label).toBeUndefined();
    }
  });

  it("includes only failing checks in repair drafts and still runs after a passing baseline with zero edits", async () => {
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
    const reply = await onBeforeSettle({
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
          results: [
            makeCheckResult({ id: "green_check", exitCode: 0, tail: "pass" }),
            makeCheckResult({ id: "red_check", exitCode: 1, tail: "boom" }),
          ],
        });
      },
    });
    expect(reply?.continue).toBe(true);
    const draft = reply?.entries?.[0];
    if (draft?.type !== "custom_message" || typeof draft.content !== "string") {
      throw new Error("Expected repair custom_message draft.");
    }
    expect(draft.content).toContain("- red_check (exit 1): boom");
    expect(draft.content).not.toContain("green_check");
  });
});
