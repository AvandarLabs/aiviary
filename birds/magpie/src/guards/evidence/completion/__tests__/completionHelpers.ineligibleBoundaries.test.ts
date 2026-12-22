import type { AgentBeforeSettleEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  asExtensionContext,
  createGuardTestContext,
} from "../../../bindGuards/__tests__/bindGuardsTestHelpers.ts";
import { createRun } from "../../../bindGuards/createRun/createRun.ts";
import type { Pass } from "../../runChecks/runChecks.ts";
import { createCompletionState, onBeforeSettle } from "../completionHelpers.ts";
import { makeBeforeSettleEvent } from "./completionTestHelpers.ts";

describe("evidence completion ineligible boundaries", () => {
  it("refuses ineligible boundaries including error, cancellation, terminal length, prior continue, and pending queues", async () => {
    const cases: Array<{
      label: string;
      setup: () => {
        ctxHandle: ReturnType<typeof createGuardTestContext>;
        run: ReturnType<typeof createRun>;
        state: ReturnType<typeof createCompletionState>;
        event: AgentBeforeSettleEvent;
        isCurrent?: () => boolean;
        isHealthy?: () => boolean;
        signal?: AbortSignal;
      };
    }> = [
      {
        label: "incomplete baseline",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: false,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
          };
        },
      },
      {
        label: "outcome error",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent({ outcome: "error" }),
          };
        },
      },
      {
        label: "outcome aborted",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent({ outcome: "aborted" }),
          };
        },
      },
      {
        label: "terminal length with completed outcome",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "length",
            }),
            event: makeBeforeSettleEvent({ outcome: "completed" }),
          };
        },
      },
      {
        label: "prior handler set event.continue",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent({ shouldContinue: true }),
          };
        },
      },
      {
        label: "preview pendingMessages nonempty",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent({
              pendingMessages: [
                { role: "user", content: "queued", timestamp: 0 },
              ],
            }),
          };
        },
      },
      {
        label: "live ctx.hasPendingMessages true",
        setup: () => {
          const ctxHandle = createGuardTestContext({ pendingMessages: true });
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
          };
        },
      },
      {
        label: "unhealthy runtime",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
            isHealthy: () => {
              return false;
            },
          };
        },
      },
      {
        label: "already stopped run",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          const run = createRun({
            ctx,
            now: () => {
              return 0;
            },
          });
          run.stop("tool-repetition");
          return {
            ctxHandle,
            run,
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
          };
        },
      },
      {
        label: "aborted signal",
        setup: () => {
          const abortController = new AbortController();
          abortController.abort();
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
            signal: abortController.signal,
          };
        },
      },
      {
        label: "non-current run",
        setup: () => {
          const ctxHandle = createGuardTestContext();
          const ctx = asExtensionContext(ctxHandle.ctx);
          return {
            ctxHandle,
            run: createRun({
              ctx,
              now: () => {
                return 0;
              },
            }),
            state: createCompletionState({
              baselineComplete: true,
              lastAssistantStopReason: "stop",
            }),
            event: makeBeforeSettleEvent(),
            isCurrent: () => {
              return false;
            },
          };
        },
      },
    ];

    for (const testCase of cases) {
      const { ctxHandle, run, state, event, isCurrent, isHealthy, signal } =
        testCase.setup();
      const check = vi.fn<(attempt: number) => Promise<Pass>>();
      const reply = await onBeforeSettle({
        event,
        ctx: asExtensionContext(ctxHandle.ctx),
        run,
        state,
        isCurrent:
          isCurrent ??
          (() => {
            return true;
          }),
        isHealthy,
        signal,
        check,
      });
      expect(reply, testCase.label).toBeUndefined();
      expect(check, testCase.label).not.toHaveBeenCalled();
      expect(state.attempts, testCase.label).toBe(0);
      expect(state.repairs, testCase.label).toBe(0);
      expect(state.candidate, testCase.label).toBeUndefined();
    }
  });
});
