import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { enumerateDetailed } from "../../checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { makeWorkspacePathFromInput } from "../../safety/workspacePathHelpers/workspacePathHelpers.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
} from "../bindGuards.types.ts";
import { runSerially } from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createPlanningHarness,
  getPlanStatuses,
  planningGuardSuite,
  startPromptTurn,
} from "./bindGuardsPlanningTestHelpers.ts";
import {
  emitTurnWithTools,
  makeReadToolCallFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

describe("bindGuards planning liveness and budgets", () => {
  it("rechecks cancellation, deadline, liveness, settling, unready-started runs, and post-wait ctx.cwd drift", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });

    // Cancellation during wait.
    const abortController = new AbortController();
    const cancelDeferred = createDeferred<void>();
    const cancelBundle = await createPlanningHarness({
      fixture,
      signal: abortController.signal,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await cancelDeferred.promise;
          return result;
        },
      },
    });
    await startPromptTurn({ harness: cancelBundle.harness, turnIndex: 0 });
    const pendingCancel = cancelBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-cancel", "src/date.ts"),
      cancelBundle.harness.ctxHandle.ctx,
    );
    abortController.abort();
    cancelDeferred.resolve();
    expect(await pendingCancel).toMatchObject({ block: true });

    // Deadline expiry during wait.
    vi.useFakeTimers();
    const deadlineDeferred = createDeferred<void>();
    const deadlineBundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await deadlineDeferred.promise;
          return result;
        },
      },
    });
    await startPromptTurn({ harness: deadlineBundle.harness, turnIndex: 0 });
    const pendingDeadline = deadlineBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-deadline", "src/date.ts"),
      deadlineBundle.harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    deadlineDeferred.resolve();
    expect(await pendingDeadline).toMatchObject({
      block: true,
      terminate: true,
    });

    // Session failure during wait.
    vi.useRealTimers();
    const livenessDeferred = createDeferred<void>();
    const liveBundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await livenessDeferred.promise;
          return result;
        },
      },
    });
    await startPromptTurn({ harness: liveBundle.harness, turnIndex: 0 });
    const pendingLive = liveBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-fail", "src/date.ts"),
      liveBundle.harness.ctxHandle.ctx,
    );
    liveBundle.harness.session.fail({
      available: false,
      code: "resident-lost",
      message: "Resident lost mid-admission",
      fix: "Check ollama ps",
    });
    livenessDeferred.resolve();
    expect(await pendingLive).toMatchObject({ block: true });

    // Settling started while read admission is still awaiting enumeration.
    const settlingDeferred = createDeferred<void>();
    const settlingBundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await settlingDeferred.promise;
          return result;
        },
      },
    });
    await startPromptTurn({ harness: settlingBundle.harness, turnIndex: 0 });
    const pendingWhileSettling = settlingBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-settling", "src/date.ts"),
      settlingBundle.harness.ctxHandle.ctx,
    );
    const settlingPromise = settlingBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settlingBundle.harness.ctxHandle.ctx,
    );
    settlingDeferred.resolve();
    expect(await pendingWhileSettling).toMatchObject({ block: true });
    await settlingPromise;

    // Unready-started run stays blocked even if session_start activates later.
    const lateReadyBundle = await createPlanningHarness({
      fixture,
      emitSessionStart: false,
    });
    await startPromptTurn({ harness: lateReadyBundle.harness, turnIndex: 0 });
    await lateReadyBundle.harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      lateReadyBundle.harness.ctxHandle.ctx,
    );
    expect(
      await lateReadyBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("late-ready-read", "src/date.ts"),
        lateReadyBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });

    // Mutating ctx.cwd during makeWorkspacePathFromInput blocks admission.
    const driftCtxRef: { ctx?: Record<string, unknown> } = {};
    const cwdDriftBundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        makeWorkspacePathFromInputFn: async (pathOptions) => {
          const result = await makeWorkspacePathFromInput(pathOptions);
          if (driftCtxRef.ctx !== undefined) {
            driftCtxRef.ctx["cwd"] = fixture.outsideDir;
          }
          return result;
        },
      },
    });
    driftCtxRef.ctx = cwdDriftBundle.harness.ctxHandle.ctx;
    await startPromptTurn({ harness: cwdDriftBundle.harness, turnIndex: 0 });
    expect(
      await cwdDriftBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("post-wait-cwd-drift", "src/date.ts"),
        cwdDriftBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
  });

  it("preserves 60m wall-time, 100-turn, and 20-unchanged-tool-turn budgets including blocked calls and retries while preserving ordinary diagnostics", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });

    // 20 unchanged tool turns including blocked write/bash calls and retries.
    const unchangedBundle = await createPlanningHarness({ fixture });
    await unchangedBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await unchangedBundle.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await runSerially({
      items: Array.from({ length: 10 }, (_unused, index) => {
        return index;
      }),
      step: async (turn) => {
        await emitTurnWithTools({
          ext: unchangedBundle.harness.ext,
          ctx: unchangedBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolCalls: [
            {
              type: "tool_call",
              toolCallId: `blk-${turn}`,
              toolName: "bash",
              input: { command: `echo blocked-${turn}` },
            },
          ],
        });
      },
    });
    await unchangedBundle.harness.ext.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await unchangedBundle.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await runSerially({
      items: Array.from(
        { length: MAX_UNCHANGED_TURNS - 10 },
        (_unused, offset) => {
          return offset + 10;
        },
      ),
      step: async (turn) => {
        await emitTurnWithTools({
          ext: unchangedBundle.harness.ext,
          ctx: unchangedBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolCalls: [
            {
              type: "tool_call",
              toolCallId: `w-${turn}`,
              toolName: "write",
              input: { path: `f-${turn}.txt`, content: "no" },
            },
          ],
        });
      },
    });
    expect(unchangedBundle.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await unchangedBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    expect(unchangedBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      unchangedBundle.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("unchanged tool-turn budget exhausted");
    expect(getPlanStatuses(unchangedBundle.harness)).toHaveLength(1);

    // 100-turn limit stops before request 101.
    const turnsBundle = await createPlanningHarness({ fixture });
    await turnsBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      turnsBundle.harness.ctxHandle.ctx,
    );
    await runSerially({
      items: Array.from({ length: MAX_RUN_TURNS }, (_unused, index) => {
        return index;
      }),
      step: async (turn) => {
        await emitTurnWithTools({
          ext: turnsBundle.harness.ext,
          ctx: turnsBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolResultCount: 0,
        });
      },
    });
    await turnsBundle.harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: MAX_RUN_TURNS, timestamp: 0 },
      turnsBundle.harness.ctxHandle.ctx,
    );
    await turnsBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      turnsBundle.harness.ctxHandle.ctx,
    );
    expect(turnsBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      turnsBundle.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("turn budget exhausted");
    expect(getPlanStatuses(turnsBundle.harness)).toHaveLength(1);

    // 60m wall-time limit.
    vi.useFakeTimers();
    const wallBundle = await createPlanningHarness({ fixture });
    await wallBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      wallBundle.harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    await wallBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      wallBundle.harness.ctxHandle.ctx,
    );
    expect(wallBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(wallBundle.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
    expect(getPlanStatuses(wallBundle.harness)).toHaveLength(1);
  });
});
