import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeferred,
  healthyReadiness,
} from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  createSession,
  createSessionOwner,
} from "../../../runtime/session/session.ts";
import { capture } from "../../checkpoint/capture.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { bindGuards } from "../bindGuards.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestContext,
  createGuardTestExtension,
  createGuardTestHarness,
  createStubCheckpoint,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards session ownership, cancellation, and runtime refusal precedence", () => {
  it("prevents a late approval or expired timer from a replaced session from affecting its successor", async () => {
    vi.useFakeTimers();
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const owner = createSessionOwner();
    const confirmDeferred = createDeferred<boolean>();

    const session1 = suite.trackSession(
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

    const session2 = suite.trackSession(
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

    confirmDeferred.resolve(true);
    expect(await pendingDecisionPromise).toMatchObject({ block: true });
    expect(captureSpy1).not.toHaveBeenCalled();

    vi.advanceTimersByTime(WALL_BUDGET_MS - 1_000);
    expect(ctx1.abort).not.toHaveBeenCalled();
    expect(ctx2.abort).not.toHaveBeenCalled();
    expect(reportError1).not.toHaveBeenCalled();
    expect(reportError2).not.toHaveBeenCalled();

    await ext1.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctx1.ctx,
    );
    expect(reportError1).not.toHaveBeenCalled();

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
    suite.trackSession(harness.session);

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

  it("emits no budget diagnosis for user cancellation alone", async () => {
    vi.useFakeTimers();
    const userAbort = new AbortController();
    const harness = await createGuardTestHarness({
      mode: "print",
      signal: userAbort.signal,
    });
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

  it("never double-reports after a runtime refusal and leaves existing message_end replacements intact", async () => {
    vi.useFakeTimers();
    const harness = await createGuardTestHarness({ mode: "print" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);

    harness.session.fail({
      available: false,
      code: "input-unverified",
      message: "Runtime blocked unverified input",
      fix: "Check ollama ps",
    });

    const repeatingUnit = "A".repeat(63) + "B";
    const replacedMessage = {
      role: "assistant",
      content: [{ type: "text", text: repeatingUnit.repeat(3) }],
      stopReason: "error",
      errorMessage: "Magpie blocked this unreliable response.",
    };
    const endResult = await harness.ext.emit(
      "message_end",
      { type: "message_end", message: replacedMessage },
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
