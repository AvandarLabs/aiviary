import { describe, expect, it } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import { MAGPIE_MODEL } from "../model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { assertLatchedChatBlocked } from "./mainLockCoreTestHelpers.ts";
import { MAGPIE_PLAN_RPC_FLAG } from "../planning/readPolicy/readPolicyArgvHelpers.ts";
import {
  PLAN_LOCK_NONCE,
  PLAN_LOCK_RUN_ID,
  PLAN_LOCK_SUFFIX,
  PLAN_LOCK_TOKEN,
  createPlanningLockContext,
  createPlanningLockMockPi,
  extractPlanStatusPayloads,
  seedPlanningLockFixture,
  withLockEnvironment,
} from "./mainLockPlanningTestHelpers.ts";

describe("magpieModelLock planning RPC pinning", () => {
  it("pins fixed child argv suffix, confirms getFlag at session_start, emits ready/settled status, enforces read-only, and refuses replacement", async () => {
    const fixture = seedPlanningLockFixture();
    try {
      await withLockEnvironment(
        {
          argv: [
            "node",
            "pi",
            "--extension",
            "/tmp/ext.ts",
            "--append-system-prompt",
            "/tmp/SYSTEM.md",
            "--theme",
            "/tmp/magpie.json",
            "--use-theme",
            "magpie",
            "--offline",
            "--no-approve",
            "--no-skills",
            "--no-extensions",
            "--no-mcp",
            "--no-prompt-templates",
            "--no-themes",
            "--no-context-files",
            "--model",
            `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
            "--models",
            `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
            ...PLAN_LOCK_SUFFIX,
          ],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async (wireRequests) => {
          const first = createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN,
          });
          magpieModelLock(first.pi);
          expect(first.registerFlag).toHaveBeenCalledWith(
            MAGPIE_PLAN_RPC_FLAG,
            expect.objectContaining({ type: "string" }),
          );
          expect(first.registerTool).toHaveBeenCalledWith(
            expect.objectContaining({ name: "read" }),
          );

          const ctxHandle = createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await first.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          expect(extractPlanStatusPayloads(ctxHandle.setStatus)).toEqual([
            {
              version: 1,
              phase: "ready",
              runId: PLAN_LOCK_RUN_ID,
              correlation: PLAN_LOCK_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 0,
            },
          ]);

          await first.handlers.get("before_agent_start")?.(
            { type: "before_agent_start" },
            ctxHandle.ctx,
          );
          await first.handlers.get("turn_start")?.(
            { type: "turn_start", turnIndex: 0, timestamp: 0 },
            ctxHandle.ctx,
          );
          expect(
            await first.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "read-1",
                toolName: "read",
                input: { path: "src/date.ts" },
              },
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(
            await first.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "write-1",
                toolName: "write",
                input: { path: "src/date.ts", content: "x" },
              },
              ctxHandle.ctx,
            ),
          ).toMatchObject({ block: true });
          await first.handlers.get("turn_end")?.(
            {
              type: "turn_end",
              turnIndex: 0,
              message: { role: "assistant", content: [], stopReason: "stop" },
              toolResults: [],
              messageEntryId: "m-0",
              toolResultEntryIds: [],
              entries: [],
              continue: false,
              outcome: "completed",
            },
            ctxHandle.ctx,
          );
          await first.handlers.get("agent_settled")?.(
            { type: "agent_settled", aborted: false },
            ctxHandle.ctx,
          );
          expect(extractPlanStatusPayloads(ctxHandle.setStatus)).toEqual([
            {
              version: 1,
              phase: "ready",
              runId: PLAN_LOCK_RUN_ID,
              correlation: PLAN_LOCK_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 0,
            },
            {
              version: 1,
              phase: "settled",
              runId: PLAN_LOCK_RUN_ID,
              correlation: PLAN_LOCK_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 1,
            },
          ]);

          await first.handlers.get("session_before_switch")?.(
            { type: "session_before_switch", reason: "new" },
            ctxHandle.ctx,
          );
          expect(
            await first.handlers.get("input")?.(
              { type: "input", text: "after switch", source: "rpc" },
              ctxHandle.ctx,
            ),
          ).toEqual({ action: "handled" });

          // Second magpieModelLock on same owner refuses replacement cleanly.
          const second = createPlanningLockMockPi({
            "magpie-plan-rpc": PLAN_LOCK_TOKEN,
          });
          magpieModelLock(second.pi);
          const secondCtx = createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await second.handlers.get("session_start")?.(
            { type: "session_start", reason: "reload" },
            secondCtx.ctx,
          );
          expect(extractPlanStatusPayloads(secondCtx.setStatus)).toHaveLength(
            0,
          );
          expect(
            await second.handlers.get("input")?.(
              { type: "input", text: "after reload", source: "rpc" },
              secondCtx.ctx,
            ),
          ).toEqual({ action: "handled" });
          await assertLatchedChatBlocked(wireRequests);
          await second.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            secondCtx.ctx,
          );
        },
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("ignores lookalike planning tokens after a real -- delimiter and keeps ordinary binding unchanged", async () => {
    const fixture = seedPlanningLockFixture();
    try {
      await withLockEnvironment(
        {
          argv: [
            "node",
            "pi",
            "--mode",
            "rpc",
            "--no-session",
            "--",
            "--mode",
            "rpc",
            "--no-session",
            "--magpie-plan-rpc",
            PLAN_LOCK_TOKEN,
          ],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const mock = createPlanningLockMockPi({});
          magpieModelLock(mock.pi);
          const ctxHandle = createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await mock.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          expect(extractPlanStatusPayloads(ctxHandle.setStatus)).toHaveLength(
            0,
          );
          expect(
            await mock.handlers.get("input")?.(
              { type: "input", text: "ordinary prompt", source: "rpc" },
              ctxHandle.ctx,
            ),
          ).toEqual({ action: "continue" });
          await mock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            ctxHandle.ctx,
          );
        },
      );
    } finally {
      fixture.cleanup();
    }
  });
});
