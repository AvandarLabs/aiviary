import { afterEach, describe, expect, it, vi } from "vitest";
import { bindGuards } from "../bindGuards.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestExtension,
  createGuardTestHarness,
  createReadyGuardSession,
} from "./bindGuardsTestHelpers.ts";
import {
  emitTurnWithTools,
  makeReadToolCallFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards run lifetime, start fallbacks, and timer scheduling", () => {
  it("starts on before_agent_start and preserves state across retries, compaction, steering, follow-ups, and intermediate agent_end", async () => {
    vi.useFakeTimers();
    const harness = await createGuardTestHarness({ mode: "rpc" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );

    for (let index = 0; index < 10; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`r-${index}`, `file-${index}.txt`),
        ],
      });
    }
    await harness.ext.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).not.toHaveBeenCalled();

    for (let index = 10; index < 20; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`r-${index}`, `file-${index}.txt`),
        ],
      });
    }

    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );

    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "unchanged tool-turn budget exhausted",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "turns=20/100",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "unchanged=20/20",
    );
  });

  it("falls back to the first agent_start when before_agent_start did not fire", async () => {
    vi.useFakeTimers();
    const harness = await createGuardTestHarness({ mode: "print" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);

    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("expires a guard stop at settlement and keeps RPC and TUI usable for a fresh prompt", async () => {
    vi.useFakeTimers();
    const harness = await createGuardTestHarness({
      mode: "rpc",
      hasUI: true,
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );

    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(harness.ctxHandle.shutdown).not.toHaveBeenCalled();

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 0, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    const readDecision = await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("fresh-1", "README.md"),
      harness.ctxHandle.ctx,
    );
    expect(readDecision).toBeUndefined();
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("rejects already-aborted sessions at bindGuards entry without registering handlers", async () => {
    const { session } = await createReadyGuardSession();
    await session.dispose();
    const ext = createGuardTestExtension();
    bindGuards({ pi: ext.pi, session });
    expect(ext.handlers.size).toBe(0);
  });

  it("re-arms the wall-time timer if the clock wakes slightly early", async () => {
    let nowMs = 0;
    const scheduled: Array<{ delayMs: number; callback: () => void }> = [];
    const customClock = {
      setTimeout: (callback: () => void, delayMs: number) => {
        const entry = { delayMs, callback };
        scheduled.push(entry);
        return entry;
      },
      clearTimeout: () => {},
    };
    const harness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        now: () => {
          return nowMs;
        },
        clock: customClock,
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(WALL_BUDGET_MS);

    nowMs = WALL_BUDGET_MS - 2;
    scheduled[0]?.callback();
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.delayMs).toBe(2);

    nowMs = WALL_BUDGET_MS;
    scheduled[1]?.callback();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });
});
