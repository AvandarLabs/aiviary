import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import readDirRedirect from "../../vendor/read-dir-redirect.ts";
import { MAGPIE_PLAN_RPC_FLAG } from "../planning/readPolicy/readPolicyArgvHelpers.ts";
import {
  PLAN_LOCK_SUFFIX,
  PLAN_LOCK_TOKEN,
  createPlanningLockContext,
  createPlanningLockMockPi,
  seedPlanningLockFixture,
  withLockEnvironment,
} from "./mainLockPlanningTestHelpers.ts";

describe("magpieModelLock planning redirect isolation", () => {
  it("keeps read-dir-redirect inert at the planning result-hook boundary before filesystem lookups while preserving ordinary redirects", async () => {
    const fixture = seedPlanningLockFixture();
    const swapTarget = join(fixture.cwd, "src", "swap-target.ts");
    const outsideDir = join(fixture.root, "outside-secret-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "outside-secret-entry.txt"), "secret\n");
    writeFileSync(swapTarget, "export const original = 1;\n");

    try {
      // 1. Standard load order (magpieModelLock then readDirRedirect):
      //    readDirRedirect gets its own extension-scoped pi whose getFlag
      //    always returns undefined for magpie-plan-rpc; the real runtime
      //    owner pin alone must suppress tool_result registration.
      await withLockEnvironment(
        {
          argv: ["node", "pi", ...PLAN_LOCK_SUFFIX],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN,
          });
          const redirectMock = createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(0);
          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            createPlanningLockContext({
              cwd: fixture.cwd,
              sessionDir: fixture.sessionDir,
            }).ctx,
          );
        },
      );

      // 2. Reverse load order (readDirRedirect loaded before magpieModelLock):
      //    readDirRedirect's extension-scoped getFlag ALWAYS returns undefined
      //    for magpie-plan-rpc. Swapping an admitted file to a directory
      //    causes pinnedReadTool to throw, and the real runtime owner pin
      //    alone makes readDirRedirect return undefined BEFORE reading
      //    event.input or touching the filesystem.
      await withLockEnvironment(
        {
          argv: ["node", "pi", ...PLAN_LOCK_SUFFIX],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const redirectMock = createPlanningLockMockPi({});
          const lockMock = createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN,
          });
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(1);
          magpieModelLock(lockMock.pi);
          expect(redirectMock.pi.getFlag(MAGPIE_PLAN_RPC_FLAG)).toBeUndefined();
          const ctxHandle = createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await lockMock.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("before_agent_start")?.(
            { type: "before_agent_start" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("agent_start")?.(
            { type: "agent_start" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("turn_start")?.(
            { type: "turn_start", turnIndex: 0, timestamp: 0 },
            ctxHandle.ctx,
          );

          // Admit regular file, then swap target to a symlinked directory.
          expect(
            await lockMock.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "plan-swap-dir-1",
                toolName: "read",
                input: { path: "src/swap-target.ts" },
              },
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          unlinkSync(swapTarget);
          symlinkSync(outsideDir, swapTarget);

          const pinnedRead = lockMock.registeredTools.get("read");
          expect(pinnedRead).toBeDefined();
          let executionError: unknown;
          try {
            await pinnedRead!.execute(
              "plan-swap-dir-1",
              { path: "src/swap-target.ts" },
              undefined,
              undefined,
              ctxHandle.ctx as unknown as ExtensionToolContext,
            );
          } catch (error: unknown) {
            executionError = error;
          }
          expect(executionError).toBeInstanceOf(Error);
          expect((executionError as Error).message).toMatch(
            /Blocked planning read/i,
          );

          // Result hook must not even access event.input or touch disk.
          let inputReads = 0;
          const trappedErrorEvent = {
            type: "tool_result",
            toolCallId: "plan-swap-dir-1",
            toolName: "read",
            get input() {
              inputReads += 1;
              return { path: "src/swap-target.ts" };
            },
            content: [
              { type: "text", text: (executionError as Error).message },
            ],
            details: undefined,
            isError: true,
          };
          expect(
            await redirectMock.handlers.get("tool_result")?.(
              trappedErrorEvent,
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(inputReads).toBe(0);
          expect(ctxHandle.notify).not.toHaveBeenCalled();

          // Also inert on a real directory swap after a successful read result.
          unlinkSync(swapTarget);
          mkdirSync(swapTarget);
          writeFileSync(join(swapTarget, "secret-dir-entry.txt"), "hidden\n");
          const successSwappedEvent = {
            type: "tool_result",
            toolCallId: "plan-swap-dir-2",
            toolName: "read",
            get input() {
              inputReads += 1;
              return { path: "src/swap-target.ts" };
            },
            content: [{ type: "text", text: "export const original = 1;\n" }],
            details: undefined,
            isError: false,
          };
          expect(
            await redirectMock.handlers.get("tool_result")?.(
              successSwappedEvent,
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(inputReads).toBe(0);
          expect(ctxHandle.notify).not.toHaveBeenCalled();

          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            ctxHandle.ctx,
          );
        },
      );

      // 3. Failed planning launch also keeps readDirRedirect inert via owner
      //    pin alone (extension-scoped getFlag returns undefined).
      await withLockEnvironment(
        {
          argv: ["node", "pi", "--mode", "rpc", "--magpie-plan-rpc", "bad"],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: "bad",
          });
          const redirectMock = createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(0);
          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            createPlanningLockContext({
              cwd: fixture.cwd,
              sessionDir: fixture.sessionDir,
            }).ctx,
          );
        },
      );

      // 4. Ordinary mode (including literal `-- --magpie-plan-rpc` lookalike)
      //    retains directory listing redirect behavior.
      await withLockEnvironment(
        {
          argv: ["node", "pi", "--", "--magpie-plan-rpc", PLAN_LOCK_TOKEN],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = createPlanningLockMockPi();
          const redirectMock = createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(1);
          const ctxHandle = createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
            mode: "json",
          });
          const redirected = (await redirectMock.handlers.get("tool_result")?.(
            {
              type: "tool_result",
              toolCallId: "ordinary-dir-read",
              toolName: "read",
              input: { path: "src/swap-target.ts" },
              content: [{ type: "text", text: "EISDIR" }],
              details: undefined,
              isError: true,
            },
            ctxHandle.ctx,
          )) as {
            content?: Array<{ text?: string }>;
            details?: { readDirRedirect?: { entries: number } };
            isError?: boolean;
          };
          expect(redirected?.isError).toBe(false);
          expect(redirected?.content?.[0]?.text).toContain(
            "secret-dir-entry.txt",
          );
          expect(redirected?.details?.readDirRedirect?.entries).toBe(1);
          await lockMock.handlers.get("session_shutdown")?.(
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
