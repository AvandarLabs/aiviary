import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
} from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  createStubCheckpoint,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";
import {
  emitTurnWithTools,
  makeReadToolCallFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards wall-time and turn budget thresholds", () => {
  it("pins exact 3,599,999 ms allowed vs 3,600,000 ms exhausted and interrupts a stalled stream", async () => {
    vi.useFakeTimers();
    const harness = await createGuardTestHarness({ mode: "json" });
    suite.trackSession(harness.session);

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

    vi.advanceTimersByTime(WALL_BUDGET_MS - 1);
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("edge-ok", "a.txt"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();

    vi.advanceTimersByTime(1);
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("edge-late", "b.txt"),
        harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true, terminate: true });
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted (60m limit)",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "elapsed=60m0s",
    );
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.notify).not.toHaveBeenCalled();
  });

  it("allows turn 99 and a clean final answer on turn 100 without stopping", async () => {
    const harness = await createGuardTestHarness({ mode: "print" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    for (let index = 0; index < MAX_RUN_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolResultCount: 0,
      });
    }

    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).not.toHaveBeenCalled();
    expect(harness.onOneShotFailure).not.toHaveBeenCalled();
  });

  it("allows turn 100 tools to finish but stops continuation after turn 100 before request 101", async () => {
    const checkpointStub = createStubCheckpoint({
      observeImpl: async () => {
        return "changed";
      },
      deltaImpl: async () => {
        return { added: 1, changed: 2, deleted: 0 };
      },
    });
    const harness = await createGuardTestHarness({
      mode: "print",
      bindOverrides: {
        createWorkspaceFn: async () => {
          return createStubWorkspace();
        },
        authorizeFn: async () => {
          return {
            block: false,
            target: { path: "/tmp/a.txt", exists: false },
          };
        },
        captureFn: async () => {
          return checkpointStub.checkpoint;
        },
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    for (let index = 0; index < MAX_RUN_TURNS - 1; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          {
            type: "tool_call",
            toolCallId: `w-${index}`,
            toolName: "write",
            input: { path: `f-${index}.txt`, content: `v-${index}` },
          },
        ],
      });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    const turn100Outcomes = await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 99,
      toolCalls: [
        {
          type: "tool_call",
          toolCallId: "w-99",
          toolName: "write",
          input: { path: "f-99.txt", content: "v-99" },
        },
      ],
    });
    expect(turn100Outcomes).toEqual([undefined]);
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("turn budget exhausted (100-turn limit)");
    expect(message).toContain("turns=100/100");
    expect(message).toContain("unchanged=0/20");
    expect(message).toContain("added=1, changed=2, deleted=0");
  });

  it("stops before request 101 if a queued follow-up triggers turn_start after a tool-less turn 100", async () => {
    const harness = await createGuardTestHarness({ mode: "rpc" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    for (let index = 0; index < MAX_RUN_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolResultCount: 0,
      });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 100, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "turn budget exhausted (100-turn limit)",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "turns=100/100",
    );
  });

  it("breaks ties in strict priority order: wall > turn > unchanged", async () => {
    let nowMs = 0;
    const wallTieHarness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        now: () => {
          return nowMs;
        },
      },
    });
    suite.trackSession(wallTieHarness.session);
    await wallTieHarness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      wallTieHarness.ctxHandle.ctx,
    );
    for (let index = 0; index < MAX_RUN_TURNS - 1; index += 1) {
      await emitTurnWithTools({
        ext: wallTieHarness.ext,
        ctx: wallTieHarness.ctxHandle.ctx,
        turnIndex: index,
        toolResultCount: index >= MAX_RUN_TURNS - MAX_UNCHANGED_TURNS ? 1 : 0,
      });
    }
    await wallTieHarness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 99, timestamp: 0 },
      wallTieHarness.ctxHandle.ctx,
    );
    nowMs = WALL_BUDGET_MS;
    await wallTieHarness.ext.emit(
      "turn_end",
      {
        type: "turn_end",
        turnIndex: 99,
        message: { role: "assistant", content: [], stopReason: "toolUse" },
        toolResults: [{ role: "toolResult" }],
        messageEntryId: "m-99",
        toolResultEntryIds: [],
        entries: [],
        continue: false,
        outcome: "completed",
      },
      wallTieHarness.ctxHandle.ctx,
    );
    await wallTieHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      wallTieHarness.ctxHandle.ctx,
    );
    expect(wallTieHarness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );

    const turnTieHarness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        now: () => {
          return 10_000;
        },
      },
    });
    suite.trackSession(turnTieHarness.session);
    await turnTieHarness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      turnTieHarness.ctxHandle.ctx,
    );
    for (let index = 0; index < MAX_RUN_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: turnTieHarness.ext,
        ctx: turnTieHarness.ctxHandle.ctx,
        turnIndex: index,
        toolResultCount: index >= MAX_RUN_TURNS - MAX_UNCHANGED_TURNS ? 1 : 0,
      });
    }
    await turnTieHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      turnTieHarness.ctxHandle.ctx,
    );
    expect(turnTieHarness.reportError.mock.calls[0]?.[0].message).toContain(
      "turn budget exhausted (100-turn limit)",
    );
  });
});
