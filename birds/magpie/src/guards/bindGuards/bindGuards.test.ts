import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ToolCallEvent,
  ToolExecutionUpdateEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeferred,
  healthyReadiness,
} from "../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  createSession,
  createSessionOwner,
  type ChildSession,
} from "../../runtime/session/session.ts";
import { capture } from "../checkpoint/checkpoint.ts";
import { createWorkspace } from "../safety/paths.ts";
import { authorize } from "../safety/safety.ts";
import { createSafetyTempFixture } from "../safety/safetyTestHelpers.ts";
import { createShell } from "../shell/shell.ts";
import { bindGuards } from "./bindGuards.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
} from "./bindGuards.types.ts";
import {
  asExtensionContext,
  buildReadToolCall,
  buildReadToolResult,
  createGuardTestContext,
  createGuardTestExtension,
  createGuardTestHarness,
  createReadyGuardSession,
  createStubCheckpoint,
  createStubWorkspace,
  emitTurnWithTools,
} from "./bindGuardsTestHelpers.ts";
import { buildHandBack } from "./handBack.ts";
import { createRun } from "./run.ts";

const activeSessions: ChildSession[] = [];
const cleanups: Array<() => Promise<void>> = [];

function _trackSession(session: ChildSession): ChildSession {
  activeSessions.push(session);
  return session;
}

describe("bindGuards lifecycle, budgets, gates, and hand-back", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      activeSessions.splice(0).map((session) => {
        return session.dispose();
      }),
    );
    await Promise.all(
      cleanups.splice(0).map((cleanup) => {
        return cleanup();
      }),
    );
  });

  describe("run lifetime, start fallbacks, and continuations", () => {
    it("starts on before_agent_start and preserves state across retries, compaction, steering, follow-ups, and intermediate agent_end", async () => {
      vi.useFakeTimers();
      const harness = await createGuardTestHarness({ mode: "rpc" });
      _trackSession(harness.session);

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

      // 10 unchanged turns before intermediate agent_end (retry/compaction).
      for (let index = 0; index < 10; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`r-${index}`, `file-${index}.txt`)],
        });
      }
      await harness.ext.emit(
        "agent_end",
        { type: "agent_end", messages: [] },
        harness.ctxHandle.ctx,
      );
      // Automatic continuation emits agent_start again without agent_settled.
      await harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).not.toHaveBeenCalled();

      // 10 more unchanged turns hit the 20-unchanged limit on the same run.
      for (let index = 10; index < 20; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`r-${index}`, `file-${index}.txt`)],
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
      _trackSession(harness.session);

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
      _trackSession(harness.session);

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

      // Fresh prompt starts a brand-new run with full budgets.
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
        buildReadToolCall("fresh-1", "README.md"),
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
  });

  describe("budget thresholds, boundaries, progress resets, and ties", () => {
    it("pins exact 3,599,999 ms allowed vs 3,600,000 ms exhausted and interrupts a stalled stream", async () => {
      vi.useFakeTimers();
      const harness = await createGuardTestHarness({ mode: "json" });
      _trackSession(harness.session);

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
      const decisionBeforeDeadline = await harness.ext.emit(
        "tool_call",
        buildReadToolCall("edge-ok", "a.txt"),
        harness.ctxHandle.ctx,
      );
      expect(decisionBeforeDeadline).toBeUndefined();

      // Stream stalls; advancing the last 1 ms trips the timer and aborts once.
      vi.advanceTimersByTime(1);
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      const decisionAtDeadline = await harness.ext.emit(
        "tool_call",
        buildReadToolCall("edge-late", "b.txt"),
        harness.ctxHandle.ctx,
      );
      expect(decisionAtDeadline).toMatchObject({
        block: true,
        terminate: true,
      });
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
      _trackSession(harness.session);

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
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      // 99 tool-bearing turns with verified changes stay below unchanged cap.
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

      // Turn 100 runs its tool call, then stops before request 101 at turn_end.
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
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain("turn budget exhausted (100-turn limit)");
      expect(message).toContain("turns=100/100");
      expect(message).toContain("unchanged=0/20");
      expect(message).toContain("added=1, changed=2, deleted=0");
    });

    it("stops before request 101 if a queued follow-up triggers turn_start after a tool-less turn 100", async () => {
      const harness = await createGuardTestHarness({ mode: "rpc" });
      _trackSession(harness.session);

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

    it("pins 19 vs 20 unchanged turns, gives no credit for failed/identical/unknown observations, and resets on real changes", async () => {
      const observationsQueue: Array<"unchanged" | "unknown" | "changed"> = [
        "unchanged", // failed edit
        "unchanged", // identical rewrite
        "unknown", // unknown rescan counts unchanged
        "changed", // real change resets unchangedTurns and repetition!
      ];
      const checkpointStub = createStubCheckpoint({
        observeImpl: async () => {
          return observationsQueue.shift() ?? "unchanged";
        },
      });
      const harness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          createWorkspaceFn: async () => {
            return createStubWorkspace();
          },
          authorizeFn: async () => {
            return {
              block: false,
              target: { path: "/tmp/a.txt", exists: true },
            };
          },
          captureFn: async () => {
            return checkpointStub.checkpoint;
          },
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );

      // 16 pre-capture read-only turns -> unchanged = 16
      for (let index = 0; index < 16; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`pre-${index}`, `file-${index}.txt`)],
        });
      }
      // 3 post-capture turns: unchanged (17), unchanged (18), unknown (19)
      for (let index = 16; index < 19; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [
            {
              type: "tool_call",
              toolCallId: `edit-${index}`,
              toolName: "edit",
              input: { path: `f-${index}.txt`, edits: [] },
            },
          ],
        });
      }
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      // Trigger two repetition blocks right before real progress.
      const dupCall = buildReadToolCall("dup-1", "same.txt");
      expect(
        await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(
        await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(
        await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
      ).toMatchObject({
        block: true,
      });
      expect(
        await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
      ).toMatchObject({
        block: true,
      });
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      // Real change on turn 20 resets unchangedTurns and clears repetition.
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: 19,
        toolCalls: [
          {
            type: "tool_call",
            toolCallId: "real-edit",
            toolName: "edit",
            input: { path: "real.txt", edits: [] },
          },
        ],
      });
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      // Legitimate retry of dupCall is allowed again after verified progress!
      expect(
        await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
      ).toBeUndefined();

      // Now run 20 unchanged turns to hit the unchanged limit.
      for (let index = 20; index < 20 + MAX_UNCHANGED_TURNS; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`post-${index}`, `p-${index}.txt`)],
        });
      }
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain("unchanged tool-turn budget exhausted");
      expect(message).toContain("unchanged=20/20");
      expect(message).toContain("repetition_blocks=2");
    });

    it("breaks ties in strict table order: wall > turn > unchanged", async () => {
      // Tie 1: wall + turn 100 + unchanged 20 -> wall wins.
      let nowMs = 0;
      const wallTieHarness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          now: () => {
            return nowMs;
          },
        },
      });
      _trackSession(wallTieHarness.session);
      await wallTieHarness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        wallTieHarness.ctxHandle.ctx,
      );
      for (let index = 0; index < MAX_RUN_TURNS - 1; index += 1) {
        const isUnchangedToolTurn =
          index >= MAX_RUN_TURNS - MAX_UNCHANGED_TURNS;
        await emitTurnWithTools({
          ext: wallTieHarness.ext,
          ctx: wallTieHarness.ctxHandle.ctx,
          turnIndex: index,
          toolResultCount: isUnchangedToolTurn ? 1 : 0,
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

      // Tie 2: turn 100 + unchanged 20 (wall < 60m) -> turn-limit wins.
      const turnTieHarness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          now: () => {
            return 10_000;
          },
        },
      });
      _trackSession(turnTieHarness.session);
      await turnTieHarness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        turnTieHarness.ctxHandle.ctx,
      );
      for (let index = 0; index < MAX_RUN_TURNS; index += 1) {
        const isUnchangedToolTurn =
          index >= MAX_RUN_TURNS - MAX_UNCHANGED_TURNS;
        await emitTurnWithTools({
          ext: turnTieHarness.ext,
          ctx: turnTieHarness.ctxHandle.ctx,
          turnIndex: index,
          toolResultCount: isUnchangedToolTurn ? 1 : 0,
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

  describe("Review Focus #5: session replacement, late approvals, and stale timers", () => {
    it("prevents a late approval or expired timer from a replaced session from affecting its successor", async () => {
      vi.useFakeTimers();
      const fixture = await createSafetyTempFixture();
      cleanups.push(fixture.cleanup);
      const owner = createSessionOwner();

      const confirmDeferred = createDeferred<boolean>();
      const session1 = _trackSession(
        createSession({
          owner,
          check: async () => {
            return healthyReadiness();
          },
          publish: () => {},
          onFailure: () => {},
          onDispose: async () => {},
        }),
      );
      await session1.start();

      const ext1 = createGuardTestExtension();
      const ctx1 = createGuardTestContext({
        mode: "rpc",
        cwd: fixture.cwd,
        hasUI: true,
        confirm: async () => {
          return confirmDeferred.promise;
        },
      });
      const reportError1 = vi.fn();
      const captureSpy1 = vi.fn(capture);
      bindGuards({
        pi: ext1.pi,
        session: session1,
        packageDir: fixture.packageDir,
        reportError: reportError1,
        captureFn: captureSpy1,
      });

      await ext1.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        ctx1.ctx,
      );
      await ext1.emit(
        "turn_start",
        { type: "turn_start", turnIndex: 0, timestamp: 0 },
        ctx1.ctx,
      );

      const externalWrite: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "ext-write-1",
        toolName: "write",
        input: { path: join(fixture.outsideDir, "escape.txt"), content: "hi" },
      };
      const pendingDecisionPromise = ext1.emit(
        "tool_call",
        externalWrite,
        ctx1.ctx,
      );
      await vi.waitFor(() => {
        expect(ctx1.confirm).toHaveBeenCalledTimes(1);
      });

      // Replace session 1 with session 2 on the same owner (aborts signal).
      const session2 = _trackSession(
        createSession({
          owner,
          check: async () => {
            return healthyReadiness();
          },
          publish: () => {},
          onFailure: () => {},
          onDispose: async () => {},
        }),
      );
      await session2.start();

      const ext2 = createGuardTestExtension();
      const ctx2 = createGuardTestContext({
        mode: "rpc",
        cwd: fixture.cwd,
        hasUI: true,
      });
      const reportError2 = vi.fn();
      bindGuards({
        pi: ext2.pi,
        session: session2,
        packageDir: fixture.packageDir,
        reportError: reportError2,
      });

      await ext2.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        ctx2.ctx,
      );
      await ext2.emit(
        "turn_start",
        { type: "turn_start", turnIndex: 0, timestamp: 0 },
        ctx2.ctx,
      );

      // Late approval resolves true on replaced session 1.
      confirmDeferred.resolve(true);
      const lateDecision = await pendingDecisionPromise;
      expect(lateDecision).toMatchObject({ block: true });
      expect(captureSpy1).not.toHaveBeenCalled();

      // Advance near session 1's old deadline; session 2 stays clean.
      vi.advanceTimersByTime(WALL_BUDGET_MS - 1_000);
      expect(ctx1.abort).not.toHaveBeenCalled();
      expect(ctx2.abort).not.toHaveBeenCalled();
      expect(reportError1).not.toHaveBeenCalled();
      expect(reportError2).not.toHaveBeenCalled();

      // Late settlement on replaced session 1 is ignored.
      await ext1.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        ctx1.ctx,
      );
      expect(reportError1).not.toHaveBeenCalled();

      // Session 2 settles cleanly.
      await ext2.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        ctx2.ctx,
      );
      expect(reportError2).not.toHaveBeenCalled();
    });

    it("cancels timers on session_shutdown and ignores late delta after replacement during settlement", async () => {
      vi.useFakeTimers();
      const owner = createSessionOwner();
      const deltaDeferred = createDeferred<{
        added: number;
        changed: number;
        deleted: number;
      }>();
      const checkpointStub = createStubCheckpoint({
        deltaImpl: () => {
          return deltaDeferred.promise;
        },
      });
      const harness = await createGuardTestHarness({
        owner,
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
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-1",
          toolName: "write",
          input: { path: "a.txt", content: "x" },
        },
        harness.ctxHandle.ctx,
      );
      vi.advanceTimersByTime(WALL_BUDGET_MS);
      const settlingPromise = harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );

      // Session shuts down while delta is still pending.
      await harness.ext.emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "reload" },
        harness.ctxHandle.ctx,
      );
      deltaDeferred.resolve({ added: 1, changed: 0, deleted: 0 });
      await settlingPromise;

      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    });
  });

  describe("cancellation and M3 precedence", () => {
    it("emits no budget diagnosis for user cancellation alone", async () => {
      vi.useFakeTimers();
      const userAbort = new AbortController();
      const harness = await createGuardTestHarness({
        mode: "print",
        signal: userAbort.signal,
      });
      _trackSession(harness.session);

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
      userAbort.abort();
      vi.advanceTimersByTime(WALL_BUDGET_MS);
      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );

      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    });

    it("never double-reports after an M3 runtime refusal and leaves M3 message_end replacements intact", async () => {
      vi.useFakeTimers();
      const harness = await createGuardTestHarness({ mode: "print" });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      vi.advanceTimersByTime(WALL_BUDGET_MS);

      // M3 latches a runtime failure before settlement.
      harness.session.fail({
        available: false,
        code: "input-unverified",
        message: "M3 blocked unverified input",
        fix: "Check ollama ps",
      });

      const repeatingUnit = "A".repeat(63) + "B";
      const m3ReplacedMessage = {
        role: "assistant",
        content: [{ type: "text", text: repeatingUnit.repeat(3) }],
        stopReason: "error",
        errorMessage: "Magpie blocked this unreliable response.",
      };
      const endResult = await harness.ext.emit(
        "message_end",
        { type: "message_end", message: m3ReplacedMessage },
        harness.ctxHandle.ctx,
      );
      expect(endResult).toBeUndefined();

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    });
  });

  describe("assistant repetition, tool_call ordering, checkpoint sharing, observations, and shell bounds", () => {
    it("returns an empty same-role aborted replacement on final-only match and never prints reasoning", async () => {
      const harness = await createGuardTestHarness({ mode: "print" });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "message_start",
        { type: "message_start", message: { role: "assistant", content: [] } },
        harness.ctxHandle.ctx,
      );

      const secretThinking =
        "TOP-SECRET-REASONING-0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";
      const finalMessage = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: secretThinking.repeat(3) },
          {
            type: "toolCall",
            id: "tc-1",
            name: "write",
            arguments: { path: "x" },
          },
        ],
        stopReason: "toolUse",
      };
      const replacement = await harness.ext.emit(
        "message_end",
        { type: "message_end", message: finalMessage },
        harness.ctxHandle.ctx,
      );
      expect(replacement).toEqual({
        message: {
          ...finalMessage,
          role: "assistant",
          content: [],
          stopReason: "aborted",
          errorMessage: "Request was aborted",
        },
      });
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(harness.reportError.mock.calls)).not.toContain(
        "TOP-SECRET-REASONING",
      );
      expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
        "repeated assistant output detected",
      );
    });

    it("shares one lazily memoized checkpoint across concurrent admissions, denies on capture failure, and skips re-prompting", async () => {
      const fixture = await createSafetyTempFixture();
      cleanups.push(fixture.cleanup);
      await writeFile(join(fixture.cwd, "existing.txt"), "before\n", "utf8");

      const captureDeferred =
        createDeferred<Awaited<ReturnType<typeof capture>>>();
      const captureSpy = vi.fn(() => {
        return captureDeferred.promise;
      });
      const harness = await createGuardTestHarness({
        mode: "rpc",
        cwd: fixture.cwd,
        hasUI: true,
        bindOverrides: {
          packageDir: fixture.packageDir,
          createWorkspaceFn: createWorkspace,
          authorizeFn: authorize,
          captureFn: captureSpy,
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      const writeOne: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "w-concurrent-1",
        toolName: "write",
        input: { path: "existing.txt", content: "after-1\n" },
      };
      const editTwo: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "e-concurrent-2",
        toolName: "edit",
        input: {
          path: "existing.txt",
          edits: [{ oldText: "before", newText: "after" }],
        },
      };
      const [promiseOne, promiseTwo] = [
        harness.ext.emit("tool_call", writeOne, harness.ctxHandle.ctx),
        harness.ext.emit("tool_call", editTwo, harness.ctxHandle.ctx),
      ];
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });

      const realWorkspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      captureDeferred.resolve(await capture(realWorkspace));
      expect(await promiseOne).toBeUndefined();
      expect(await promiseTwo).toBeUndefined();
      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();

      // Admitted mutations emit metadata-only observations (rewrite + edit).
      expect(harness.ext.appendEntry).toHaveBeenCalledWith("magpie-guards", {
        kind: "rewrite",
        count: 1,
      });
      expect(harness.ext.appendEntry).toHaveBeenCalledWith("magpie-guards", {
        kind: "unread-edit",
        count: 1,
      });

      // Prior stock read suppresses unread-edit on a subsequent edit.
      await harness.ext.emit(
        "tool_result",
        buildReadToolResult("r-1", "existing.txt"),
        harness.ctxHandle.ctx,
      );
      const editAfterRead: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "e-after-read",
        toolName: "edit",
        input: {
          path: "existing.txt",
          edits: [{ oldText: "after", newText: "final" }],
        },
      };
      expect(
        await harness.ext.emit(
          "tool_call",
          editAfterRead,
          harness.ctxHandle.ctx,
        ),
      ).toBeUndefined();
      expect(harness.ext.appendEntry).toHaveBeenCalledTimes(2);
    });

    it("denies mutations when checkpoint capture fails and reports absent/unknown baseline", async () => {
      const harness = await createGuardTestHarness({
        mode: "print",
        bindOverrides: {
          createWorkspaceFn: async () => {
            return createStubWorkspace();
          },
          authorizeFn: async () => {
            return {
              block: false,
              target: { path: "/tmp/a.txt", exists: true },
            };
          },
          captureFn: async () => {
            throw new Error("disk full");
          },
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      const writeDecision = await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-fail-cap",
          toolName: "write",
          input: { path: "a.txt", content: "x" },
        },
        harness.ctxHandle.ctx,
      );
      expect(writeDecision).toMatchObject({ block: true });
      expect(harness.ext.appendEntry).not.toHaveBeenCalled();

      // Trigger stop and confirm hand-back reports failed capture + unknown.
      const dupRead = buildReadToolCall("d", "x.txt");
      for (let index = 0; index < 5; index += 1) {
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx);
      }
      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain(
        "checkpoint=absent (capture failed), baseline=unknown",
      );
      expect(message).toContain("checkpoint_blocks=1");
      expect(message).toContain("repetition_blocks=3");
    });

    it("hashes bash calls before timeout injection, refuses invalid timeouts, and forwards post-abort shell results", async () => {
      const fixture = await createSafetyTempFixture();
      cleanups.push(fixture.cleanup);
      const rawSpillPath = join(fixture.tmpDir, "pi-bash-0123456789abcdef.log");
      await writeFile(rawSpillPath, "full raw output line\n", "utf8");

      let nowMs = 0;
      const harness = await createGuardTestHarness({
        mode: "print",
        cwd: fixture.cwd,
        bindOverrides: {
          packageDir: fixture.packageDir,
          now: () => {
            return nowMs;
          },
          createWorkspaceFn: createWorkspace,
          authorizeFn: authorize,
          captureFn: capture,
          createShellFn: createShell,
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );

      // Invalid timeout is refused explicitly without mutating input.
      const invalidBash: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "b-bad",
        toolName: "bash",
        input: { command: "echo ok", timeout: -5 },
      };
      expect(
        await harness.ext.emit("tool_call", invalidBash, harness.ctxHandle.ctx),
      ).toMatchObject({ block: true });
      expect(invalidBash.input.timeout).toBe(-5);

      // Call 1 with no timeout injects 120s.
      const bashOne: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "b-1",
        toolName: "bash",
        input: { command: "echo hi" },
      };
      expect(
        await harness.ext.emit("tool_call", bashOne, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(bashOne.input.timeout).toBe(120);

      // Leave 45.5s remaining: Call 2 clamps timeout to 45.5s,
      // yet still hashes identically to Call 1!
      nowMs = WALL_BUDGET_MS - 45_500;
      const bashTwo: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "b-2",
        toolName: "bash",
        input: { command: "echo hi" },
      };
      expect(
        await harness.ext.emit("tool_call", bashTwo, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(bashTwo.input.timeout).toBe(45.5);

      // Call 3 is blocked by repetition before timeout injection.
      const bashThree: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "b-3",
        toolName: "bash",
        input: { command: "echo hi" },
      };
      expect(
        await harness.ext.emit("tool_call", bashThree, harness.ctxHandle.ctx),
      ).toMatchObject({ block: true });
      expect(bashThree.input.timeout).toBeUndefined();

      // Wall-time expires while b-2 finishes; post-abort spill still retains.
      nowMs = WALL_BUDGET_MS;
      const lateCall: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "b-after",
        toolName: "read",
        input: { path: "README.md" },
      };
      expect(
        await harness.ext.emit("tool_call", lateCall, harness.ctxHandle.ctx),
      ).toMatchObject({ block: true, terminate: true });

      const updateEvent: ToolExecutionUpdateEvent = {
        type: "tool_execution_update",
        toolCallId: "b-2",
        toolName: "bash",
        args: { command: "echo hi" },
        partialResult: { details: { fullOutputPath: rawSpillPath } },
      };
      await harness.ext.emit(
        "tool_execution_update",
        updateEvent,
        harness.ctxHandle.ctx,
      );

      const finishEvent: ToolResultEvent = {
        type: "tool_result",
        toolCallId: "b-2",
        toolName: "bash",
        input: { command: "echo hi" },
        content: [
          {
            type: "text",
            text: `tail\n\n[Showing lines 1-1 of 10 (50.0KB limit). Full output: ${rawSpillPath}]\n\nCommand timed out after 45.5 seconds`,
          },
        ],
        details: undefined,
        isError: true,
      };
      const rewritten = (await harness.ext.emit(
        "tool_result",
        finishEvent,
        harness.ctxHandle.ctx,
      )) as { details?: { fullOutputPath?: string } } | undefined;
      expect(rewritten?.details?.fullOutputPath).toContain("/guards/run-");
      expect(rewritten?.details?.fullOutputPath).toContain("/spills/bash-");

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const reportCall = harness.reportError.mock.calls[0]?.[0];
      expect(reportCall?.message).toContain(
        "last shell failure: timeout after 45.5s",
      );
      expect(reportCall?.message).toContain(
        rewritten?.details?.fullOutputPath ?? "",
      );
      expect(reportCall?.message).not.toContain("echo hi");
    });

    it("counts safety denials separately from loop blocks and stops mixed batches on the 3rd loop block", async () => {
      const harness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          createWorkspaceFn: async () => {
            return createStubWorkspace();
          },
          authorizeFn: async () => {
            return { block: true, reason: "Refused protected path." };
          },
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );

      // 3 distinct safety denials do NOT stop the run.
      for (let index = 0; index < 3; index += 1) {
        const decision = await harness.ext.emit(
          "tool_call",
          {
            type: "tool_call",
            toolCallId: `safe-${index}`,
            toolName: "write",
            input: { path: `.env.${index}`, content: "SECRET=1" },
          },
          harness.ctxHandle.ctx,
        );
        expect(decision).toMatchObject({ block: true });
      }
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      // 3rd repetition block in mixed batch stops run and blocks marker write.
      const dupRead = buildReadToolCall("dup", "a.txt");
      expect(
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
      ).toBeUndefined();
      expect(
        await harness.ext.emit(
          "tool_call",
          buildReadToolCall("other", "b.txt"),
          harness.ctxHandle.ctx,
        ),
      ).toBeUndefined();
      expect(
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
      ).toMatchObject({
        block: true,
      });
      expect(
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
      ).toMatchObject({
        block: true,
      });
      expect(
        await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
      ).toMatchObject({
        block: true,
        terminate: true,
      });
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      const markerWrite = await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "marker",
          toolName: "write",
          input: { path: "marker.txt", content: "nope" },
        },
        harness.ctxHandle.ctx,
      );
      expect(markerWrite).toMatchObject({ block: true, terminate: true });

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain("repetition_blocks=3, safety_blocks=3");
      expect(message).not.toContain("SECRET=1");
    });
  });

  describe("buildHandBack formatting, freezing, unknowns, and path escaping", () => {
    it("escapes control, ANSI, and bidi characters in paths and reports unknown deltas safely", async () => {
      const ctxHandle = createGuardTestContext({ mode: "print" });
      let nowMs = 1_000;
      const run = createRun({
        ctx: asExtensionContext(ctxHandle.ctx),
        now: () => {
          return nowMs;
        },
      });
      const dirtyDirectory = "/tmp/guards/run-\x1b[31m\n\u202eevil";
      await run.ensureCheckpoint({
        workspace: createStubWorkspace(),
        captureFn: async () => {
          return {
            directory: dirtyDirectory,
            observe: async () => {
              return "unknown";
            },
            delta: async () => {
              return "unknown";
            },
          };
        },
      });
      run.recordTurnStart();
      run.recordToolTurnProgress("unknown");
      run.incrementSafetyBlocks();
      nowMs = 13_500;
      run.stop("unchanged-turns");

      const frozenBeforeDelay = run.freeze();
      nowMs = 999_000;
      const report = await buildHandBack(run);

      expect(frozenBeforeDelay.elapsedMs).toBe(12_500);
      expect(report.message).toContain("elapsed=12.5s");
      expect(report.message).toContain("turns=1/100");
      expect(report.message).toContain("unchanged=1/20 (unknown_scans=1)");
      expect(report.message).toContain("repetition_blocks=0, safety_blocks=1");
      expect(report.message).toContain("baseline delta=unknown");
      expect(report.message).toContain("checks unverified");
      const hasUnsafeControl = (text: string): boolean => {
        return [...text].some((character) => {
          const code = character.codePointAt(0) ?? 0;
          return (
            code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x202e
          );
        });
      };
      expect(report.message).toContain("\\x1b[31m\\n\\u202eevil");
      expect(hasUnsafeControl(report.message)).toBe(false);
      expect(hasUnsafeControl(report.fix)).toBe(false);
      expect(report.fix).toContain("manifest.json");
    });

    it("rejects already-aborted sessions at bindGuards entry without registering handlers", async () => {
      const { session } = await createReadyGuardSession();
      await session.dispose();
      const ext = createGuardTestExtension();
      bindGuards({ pi: ext.pi, session });
      expect(ext.handlers.size).toBe(0);
    });

    it("revalidates wall-time expiry after capture without prompting a second time and tracks nonzero bash exit", async () => {
      const fixture = await createSafetyTempFixture();
      cleanups.push(fixture.cleanup);
      let nowMs = 0;
      const captureDeferred =
        createDeferred<Awaited<ReturnType<typeof capture>>>();
      const captureSpy = vi.fn(() => {
        return captureDeferred.promise;
      });
      const harness = await createGuardTestHarness({
        mode: "tui",
        cwd: fixture.cwd,
        hasUI: true,
        confirm: async () => {
          return true;
        },
        bindOverrides: {
          packageDir: fixture.packageDir,
          now: () => {
            return nowMs;
          },
          createWorkspaceFn: createWorkspace,
          authorizeFn: authorize,
          captureFn: captureSpy,
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      const externalWrite: ToolCallEvent = {
        type: "tool_call",
        toolCallId: "ext-cap-wait",
        toolName: "write",
        input: {
          path: join(fixture.outsideDir, "approved.txt"),
          content: "ok",
        },
      };
      const decisionPromise = harness.ext.emit(
        "tool_call",
        externalWrite,
        harness.ctxHandle.ctx,
      );
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });

      // Wall time expires while awaiting checkpoint capture.
      nowMs = WALL_BUDGET_MS;
      const realWorkspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      captureDeferred.resolve(await capture(realWorkspace));

      const decision = await decisionPromise;
      expect(decision).toMatchObject({ block: true, terminate: true });
      expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      // Post-abort bash tool_result with exit code 2 still records lastFailure.
      await harness.ext.emit(
        "tool_result",
        {
          type: "tool_result",
          toolCallId: "b-exit-2",
          toolName: "bash",
          input: { command: "false" },
          content: [
            { type: "text", text: "err\n\nCommand exited with code 2" },
          ],
          details: undefined,
          structuredContent: { exit_code: 2 },
          isError: true,
        },
        harness.ctxHandle.ctx,
      );

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
      expect(harness.onOneShotFailure).not.toHaveBeenCalled();
      expect(harness.ctxHandle.shutdown).not.toHaveBeenCalled();
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain("wall-time budget exhausted");
      expect(message).toContain("safety_blocks=0");
      expect(message).toContain("last shell failure: exit 2");
    });

    it("detects streamed thinking repetition on message_update and replaces racing message_end", async () => {
      const harness = await createGuardTestHarness({ mode: "json" });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "message_start",
        { type: "message_start", message: { role: "assistant", content: [] } },
        harness.ctxHandle.ctx,
      );

      const unit =
        "PRIVATE-THOUGHT-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL";
      const paddedPrefix = Array.from({ length: 120 }, (_unused, index) => {
        return String.fromCharCode(65 + (index % 26));
      }).join("");
      const streamedMessage = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `${paddedPrefix}${unit.repeat(3)}` },
        ],
        stopReason: "toolUse",
      };
      await harness.ext.emit(
        "message_update",
        {
          type: "message_update",
          message: streamedMessage,
          assistantMessageEvent: { type: "thinking_delta" },
        },
        harness.ctxHandle.ctx,
      );
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      // Racing message_end still returns an empty aborted replacement.
      const replacement = await harness.ext.emit(
        "message_end",
        { type: "message_end", message: streamedMessage },
        harness.ctxHandle.ctx,
      );
      expect(replacement).toEqual({
        message: {
          ...streamedMessage,
          role: "assistant",
          content: [],
          stopReason: "aborted",
          errorMessage: "Request was aborted",
        },
      });
      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(harness.reportError.mock.calls)).not.toContain(
        "PRIVATE-THOUGHT",
      );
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
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.delayMs).toBe(WALL_BUDGET_MS);

      // Wake 2 ms early: must re-arm for 2 ms instead of stopping early.
      nowMs = WALL_BUDGET_MS - 2;
      scheduled[0]?.callback();
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
      expect(scheduled).toHaveLength(2);
      expect(scheduled[1]?.delayMs).toBe(2);

      // Final 2 ms elapses -> stops cleanly.
      nowMs = WALL_BUDGET_MS;
      scheduled[1]?.callback();
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    });
  });

  describe("post-capture target revalidation", () => {
    /** Starts a deferred-capture real-safety harness for target-swap tests. */
    async function _startDeferredCaptureHarness(
      options: Readonly<{
        confirm?: () => Promise<boolean>;
        now?: () => number;
      }> = {},
    ) {
      const fixture = await createSafetyTempFixture();
      cleanups.push(fixture.cleanup);
      const captureDeferred =
        createDeferred<Awaited<ReturnType<typeof capture>>>();
      const captureSpy = vi.fn(() => {
        return captureDeferred.promise;
      });
      const harness = await createGuardTestHarness({
        mode: "rpc",
        cwd: fixture.cwd,
        hasUI: true,
        confirm: options.confirm,
        bindOverrides: {
          packageDir: fixture.packageDir,
          now: options.now,
          createWorkspaceFn: createWorkspace,
          authorizeFn: authorize,
          captureFn: captureSpy,
        },
      });
      _trackSession(harness.session);
      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      const resolveRealCapture = async (): Promise<void> => {
        const realWorkspace = await createWorkspace({
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        });
        captureDeferred.resolve(await capture(realWorkspace));
      };
      return { fixture, harness, captureSpy, resolveRealCapture };
    }

    it("blocks an approved external write if its target swaps during checkpoint capture without prompting again", async () => {
      let nowMs = 0;
      const { fixture, harness, captureSpy, resolveRealCapture } =
        await _startDeferredCaptureHarness({
          confirm: async () => {
            return true;
          },
          now: () => {
            return nowMs;
          },
        });
      const approvedTarget = join(fixture.outsideDir, "approved.txt");
      const swappedTarget = join(fixture.outsideDir, "swapped.txt");
      await writeFile(approvedTarget, "orig\n", "utf8");
      await writeFile(swappedTarget, "secret\n", "utf8");

      const pendingDecision = harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-swap-ext",
          toolName: "write",
          input: { path: approvedTarget, content: "overwrite\n" },
        },
        harness.ctxHandle.ctx,
      );
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });
      await rm(approvedTarget);
      await symlink(swappedTarget, approvedTarget);
      await resolveRealCapture();

      expect(await pendingDecision).toMatchObject({ block: true });
      expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
      expect(harness.ext.appendEntry).not.toHaveBeenCalled();

      nowMs = WALL_BUDGET_MS;
      await harness.ext.emit(
        "turn_start",
        { type: "turn_start", turnIndex: 1, timestamp: 0 },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
        "safety_blocks=1",
      );
    });

    it("blocks an allowed inside-workspace write alias repointed outside during checkpoint capture without prompting", async () => {
      const { fixture, harness, captureSpy, resolveRealCapture } =
        await _startDeferredCaptureHarness();
      const safeFile = join(fixture.cwd, "safe.txt");
      const aliasLink = join(fixture.cwd, "link.txt");
      const escapedTarget = join(fixture.outsideDir, "escaped.txt");
      await writeFile(safeFile, "inside\n", "utf8");
      await writeFile(escapedTarget, "outside\n", "utf8");
      await symlink(safeFile, aliasLink);

      const pendingDecision = harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-swap-alias",
          toolName: "write",
          input: { path: "link.txt", content: "updated\n" },
        },
        harness.ctxHandle.ctx,
      );
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });
      await rm(aliasLink);
      await symlink(escapedTarget, aliasLink);
      await resolveRealCapture();

      expect(await pendingDecision).toMatchObject({ block: true });
      expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
      expect(harness.ext.appendEntry).not.toHaveBeenCalled();
    });

    it("blocks an allowed bash redirect if its symlink target repoints outside during checkpoint capture", async () => {
      const { fixture, harness, captureSpy, resolveRealCapture } =
        await _startDeferredCaptureHarness();
      const safeFile = join(fixture.cwd, "safe.txt");
      const aliasLink = join(fixture.cwd, "out.txt");
      const escapedTarget = join(fixture.outsideDir, "escaped.txt");
      await writeFile(safeFile, "inside\n", "utf8");
      await writeFile(escapedTarget, "outside\n", "utf8");
      await symlink(safeFile, aliasLink);

      const pendingDecision = harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "b-swap-alias",
          toolName: "bash",
          input: { command: "printf hi > out.txt" },
        },
        harness.ctxHandle.ctx,
      );
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });
      await rm(aliasLink);
      await symlink(escapedTarget, aliasLink);
      await resolveRealCapture();

      expect(await pendingDecision).toMatchObject({ block: true });
      expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
    });

    it("blocks a confirmed recursive bash delete if a protected file appears during checkpoint capture without prompting again", async () => {
      const { fixture, harness, captureSpy, resolveRealCapture } =
        await _startDeferredCaptureHarness({
          confirm: async () => {
            return true;
          },
        });
      const targetDir = join(fixture.cwd, "target-dir");
      await mkdir(targetDir, { recursive: true });
      await writeFile(join(targetDir, "keep.txt"), "ok\n", "utf8");

      const pendingDecision = harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "b-swap-protected",
          toolName: "bash",
          input: { command: "rm -rf target-dir" },
        },
        harness.ctxHandle.ctx,
      );
      await vi.waitFor(() => {
        expect(captureSpy).toHaveBeenCalledTimes(1);
      });
      await writeFile(join(targetDir, ".env"), "SECRET=1\n", "utf8");
      await resolveRealCapture();

      const decision = (await pendingDecision) as {
        block?: boolean;
        reason?: string;
      };
      expect(decision.block).toBe(true);
      expect(decision.reason).toContain(".env");
      expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
    });

    it("rechecks run ownership and remaining wall time after post-capture target revalidation before admission", async () => {
      let nowMs = 0;
      const checkpointStub = createStubCheckpoint();
      const revalidateSpy = vi.fn(async () => {
        nowMs = WALL_BUDGET_MS;
        return { ok: true as const };
      });
      const harness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          now: () => {
            return nowMs;
          },
          createWorkspaceFn: async () => {
            return createStubWorkspace();
          },
          authorizeFn: async () => {
            return {
              block: false,
              target: { path: "/tmp/a.txt", exists: false },
              revalidate: revalidateSpy,
            };
          },
          captureFn: async () => {
            return checkpointStub.checkpoint;
          },
        },
      });
      _trackSession(harness.session);

      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      const decision = await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-wall-after-reval",
          toolName: "write",
          input: { path: "a.txt", content: "x\n" },
        },
        harness.ctxHandle.ctx,
      );

      expect(revalidateSpy).toHaveBeenCalledTimes(1);
      expect(decision).toMatchObject({ block: true, terminate: true });
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
      expect(harness.ext.appendEntry).not.toHaveBeenCalled();
    });
  });

  describe("unknown scan tracking in unchanged streak and hand-back", () => {
    /** Creates a stubbed progress harness replaying `observationsQueue`. */
    async function _startObservationHarness(
      observationsQueue: Array<"changed" | "unchanged" | "unknown">,
      deltaResult: { added: number; changed: number; deleted: number } = {
        added: 1,
        changed: 0,
        deleted: 0,
      },
    ) {
      const checkpointStub = createStubCheckpoint({
        observeImpl: async () => {
          return observationsQueue.shift() ?? "unchanged";
        },
        deltaImpl: async () => {
          return deltaResult;
        },
      });
      const harness = await createGuardTestHarness({
        mode: "rpc",
        bindOverrides: {
          createWorkspaceFn: async () => {
            return createStubWorkspace();
          },
          authorizeFn: async () => {
            return {
              block: false,
              target: { path: "/tmp/seed.txt", exists: false },
            };
          },
          captureFn: async () => {
            return checkpointStub.checkpoint;
          },
        },
      });
      _trackSession(harness.session);
      await harness.ext.emit(
        "before_agent_start",
        { type: "before_agent_start" },
        harness.ctxHandle.ctx,
      );
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: 0,
        toolCalls: [
          {
            type: "tool_call",
            toolCallId: "seed-write",
            toolName: "write",
            input: { path: "seed.txt", content: "v1\n" },
          },
        ],
      });
      return harness;
    }

    it("counts unknown scans toward the 20-turn limit and reports nonzero unknown_scans even when final delta succeeds", async () => {
      const queue: Array<"changed" | "unchanged" | "unknown"> = [
        "changed",
        ...Array.from({ length: 17 }, (): "unchanged" => {
          return "unchanged";
        }),
        "unknown",
        "unknown",
        "unknown",
      ];
      const harness = await _startObservationHarness(queue, {
        added: 1,
        changed: 0,
        deleted: 0,
      });

      for (let index = 1; index <= 19; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`r-${index}`, `f-${index}.txt`)],
        });
      }
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: 20,
        toolCalls: [buildReadToolCall("r-20", "f-20.txt")],
      });
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain(
        "unchanged tool-turn budget exhausted (20 turns without verified progress)",
      );
      expect(message).toContain("unchanged=20/20 (unknown_scans=3)");
      expect(message).toContain(
        "baseline delta: added=1, changed=0, deleted=0",
      );
    });

    it("resets unknown scan count on verified progress and omits unknown_scans for verified unchanged streaks", async () => {
      const queue: Array<"changed" | "unchanged" | "unknown"> = [
        "changed",
        "unknown",
        "unknown",
        "unknown",
        "unknown",
        "changed",
        ...Array.from({ length: MAX_UNCHANGED_TURNS }, (): "unchanged" => {
          return "unchanged";
        }),
      ];
      const harness = await _startObservationHarness(queue);

      for (let index = 1; index <= 5; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`pre-${index}`, `pre-${index}.txt`)],
        });
      }
      expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

      for (let index = 6; index < 6 + MAX_UNCHANGED_TURNS; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`post-${index}`, `post-${index}.txt`)],
        });
      }
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain(
        "unchanged tool-turn budget exhausted (20 unchanged turns)",
      );
      expect(message).toContain("unchanged=20/20");
      expect(message).not.toContain("unknown_scans");
    });

    it("resets unknown scan count on verified progress so later streaks count only post-reset unknowns", async () => {
      const queue: Array<"changed" | "unchanged" | "unknown"> = [
        "changed",
        "unknown",
        "unknown",
        "unknown",
        "unknown",
        "changed",
        ...Array.from({ length: 18 }, (): "unchanged" => {
          return "unchanged";
        }),
        "unknown",
        "unknown",
      ];
      const harness = await _startObservationHarness(queue);

      for (let index = 1; index < 6 + MAX_UNCHANGED_TURNS; index += 1) {
        await emitTurnWithTools({
          ext: harness.ext,
          ctx: harness.ctxHandle.ctx,
          turnIndex: index,
          toolCalls: [buildReadToolCall(`mix-${index}`, `mix-${index}.txt`)],
        });
      }
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
      expect(message).toContain(
        "unchanged tool-turn budget exhausted (20 turns without verified progress)",
      );
      expect(message).toContain("unchanged=20/20 (unknown_scans=2)");
    });

    it("includes nonzero unknown_scans when stopping for another reason and omits it for verified unchanged turns", async () => {
      const ctxHandle = createGuardTestContext({ mode: "print" });
      const unknownRun = createRun({
        ctx: asExtensionContext(ctxHandle.ctx),
        now: () => {
          return 1_000;
        },
      });
      unknownRun.recordToolTurnProgress("unchanged");
      unknownRun.recordToolTurnProgress("unknown");
      unknownRun.recordToolTurnProgress("unknown");
      unknownRun.stop("wall-time");
      const unknownReport = await buildHandBack(unknownRun);
      expect(unknownReport.message).toContain(
        "unchanged=3/20 (unknown_scans=2)",
      );

      const verifiedRun = createRun({
        ctx: asExtensionContext(ctxHandle.ctx),
        now: () => {
          return 1_000;
        },
      });
      verifiedRun.recordToolTurnProgress("unchanged");
      verifiedRun.recordToolTurnProgress("unchanged");
      verifiedRun.stop("wall-time");
      const verifiedReport = await buildHandBack(verifiedRun);
      expect(verifiedReport.message).toContain("unchanged=2/20");
      expect(verifiedReport.message).not.toContain("unknown_scans");
    });
  });
});
