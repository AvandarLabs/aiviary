import { realpath } from "node:fs/promises";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { parsePlanningStatusText } from "../../../planning/readPolicy/readPolicyStatusHelpers.ts";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { bindGuards } from "../bindGuards.ts";
import {
  PLANNING_TEST_CORRELATION,
  PLANNING_TEST_RUN_ID,
  runSerially,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createPlanningHarness,
  emitAssistantTurnEnd,
  getPlanStatuses,
  planningGuardSuite,
  startPromptTurn,
} from "./bindGuardsPlanningTestHelpers.ts";
import {
  createGuardTestExtension,
  createGuardTestHarness,
  createReadyGuardSession,
} from "./bindGuardsTestHelpers.ts";
import { makeReadToolCallFromPath } from "./bindGuardsTurnTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

describe("bindGuards planning settlement and tool registration", () => {
  it("refuses clean settlement on non-stop outcomes, dangling turn_start, delayed abort, queue, failure, replacement, or missing readiness", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });

    // Non-"stop" assistant outcomes and dangling turn_start must not settle.
    const stopBundle = await createPlanningHarness({ fixture });
    const rejectedStopReasons = [
      "toolUse",
      "length",
      "error",
      "aborted",
    ] as const;
    await runSerially({
      items: rejectedStopReasons,
      step: async (stopReason) => {
        await startPromptTurn({ harness: stopBundle.harness, turnIndex: 0 });
        await emitAssistantTurnEnd({
          harness: stopBundle.harness,
          turnIndex: 0,
          stopReason,
        });
        await stopBundle.harness.ext.emit(
          "agent_settled",
          { type: "agent_settled", aborted: false },
          stopBundle.harness.ctxHandle.ctx,
        );
      },
    });
    // Dangling turn_start after a prior turn_end with stopReason "stop".
    await startPromptTurn({ harness: stopBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: stopBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await stopBundle.harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 1, timestamp: 0 },
      stopBundle.harness.ctxHandle.ctx,
    );
    await stopBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      stopBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(stopBundle.harness)).toHaveLength(1);

    // Delayed abort observed during settlement drain.
    let triggerObservedAbort: (() => void) | undefined;
    let pauseSettlementCwd = false;
    const settleWaitDeferred = createDeferred<string>();
    const delayedBundle = await createPlanningHarness({
      fixture,
      bindOverrides: {
        observeSessionAbort: (entry) => {
          triggerObservedAbort = entry.onAbort;
          return () => {};
        },
        resolveRealCwdFn: async (cwd) => {
          if (pauseSettlementCwd) {
            return settleWaitDeferred.promise;
          }
          return realpath(cwd);
        },
      },
    });
    expect(getPlanStatuses(delayedBundle.harness)).toHaveLength(1);
    await startPromptTurn({ harness: delayedBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: delayedBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    pauseSettlementCwd = true;
    const settlingPromise = delayedBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      delayedBundle.harness.ctxHandle.ctx,
    );
    triggerObservedAbort?.();
    settleWaitDeferred.resolve(fixture.cwd);
    await settlingPromise;
    expect(getPlanStatuses(delayedBundle.harness)).toHaveLength(1);

    // Replacement during settlement suppresses old prompt; next gets ordinal 2.
    let pauseReplaceCwd = false;
    const replaceDeferred = createDeferred<string>();
    const replaceBundle = await createPlanningHarness({
      fixture,
      bindOverrides: {
        resolveRealCwdFn: async (cwd) => {
          if (pauseReplaceCwd) {
            pauseReplaceCwd = false;
            return replaceDeferred.promise;
          }
          return realpath(cwd);
        },
      },
    });
    await startPromptTurn({ harness: replaceBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: replaceBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    pauseReplaceCwd = true;
    const firstSettle = replaceBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      replaceBundle.harness.ctxHandle.ctx,
    );
    await startPromptTurn({ harness: replaceBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: replaceBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    replaceDeferred.resolve(fixture.cwd);
    await firstSettle;
    expect(getPlanStatuses(replaceBundle.harness)).toHaveLength(1);
    await replaceBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      replaceBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(replaceBundle.harness)).toEqual([
      expect.objectContaining({ phase: "ready", promptOrdinal: 0 }),
      expect.objectContaining({ phase: "settled", promptOrdinal: 2 }),
    ]);

    // Prior clean settlement never authenticates later failed/queued prompts.
    const queueBundle = await createPlanningHarness({ fixture });
    await startPromptTurn({ harness: queueBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(queueBundle.harness)).toEqual([
      expect.objectContaining({ phase: "ready", promptOrdinal: 0 }),
      expect.objectContaining({ phase: "settled", promptOrdinal: 1 }),
    ]);

    await startPromptTurn({ harness: queueBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    queueBundle.harness.ctxHandle.setPendingMessages(true);
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    queueBundle.harness.ctxHandle.setPendingMessages(false);
    await startPromptTurn({ harness: queueBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: undefined },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    // A runtime failure during a prompt prevents clean settlement.
    await startPromptTurn({ harness: queueBundle.harness, turnIndex: 0 });
    await emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    queueBundle.harness.session.fail({
      available: false,
      code: "input-unverified",
      message: "Unverified input",
      fix: "Retry",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    // Direct user_bash is refused and latches planning failure.
    const bashBundle = await createPlanningHarness({ fixture });
    expect(
      await bashBundle.harness.ext.emit(
        "user_bash",
        {
          type: "user_bash",
          command: "echo hi",
          excludeFromContext: false,
          cwd: fixture.cwd,
        },
        bashBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({
      result: { cancelled: true, exitCode: 1 },
    });
    expect(bashBundle.harness.session.getFailure()).toBeDefined();

    // Missing readiness blocks input/reads and emits no planning status.
    const unreadyBundle = await createPlanningHarness({
      fixture,
      emitSessionStart: false,
    });
    expect(getPlanStatuses(unreadyBundle.harness)).toHaveLength(0);
    expect(
      await unreadyBundle.harness.ext.emit(
        "input",
        { type: "input", text: "goal", source: "rpc" },
        unreadyBundle.harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
    await startPromptTurn({ harness: unreadyBundle.harness, turnIndex: 0 });
    expect(
      await unreadyBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("unready-read", "src/date.ts"),
        unreadyBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
    await emitAssistantTurnEnd({
      harness: unreadyBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await unreadyBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      unreadyBundle.harness.ctxHandle.ctx,
    );
    expect(getPlanStatuses(unreadyBundle.harness)).toHaveLength(0);

    // An unready runtime at session start suppresses planning readiness.
    const coldM3Bundle = await createPlanningHarness({
      fixture,
      startSession: false,
    });
    expect(getPlanStatuses(coldM3Bundle.harness)).toHaveLength(0);

    // Status codec rejects relative cwd paths.
    expect(
      parsePlanningStatusText(
        JSON.stringify({
          version: 1,
          phase: "ready",
          runId: PLANNING_TEST_RUN_ID,
          correlation: PLANNING_TEST_CORRELATION,
          cwd: "relative/path",
          promptOrdinal: 0,
        }),
      ),
    ).toBeUndefined();
  });

  it("rejects binding planning mode together with readChecks", async () => {
    const { session } = await createReadyGuardSession();
    planningGuardSuite.trackSession(session);
    const ext = createGuardTestExtension();
    expect(() => {
      bindGuards({
        pi: ext.pi,
        session,
        readChecks: async () => {
          return {
            selection: { kind: "omitted" },
            launchCwd: "/tmp",
          };
        },
        planning: {
          runId: PLANNING_TEST_RUN_ID,
          correlation: PLANNING_TEST_CORRELATION,
        },
      });
    }).toThrow(/planning|readChecks|check/i);
  });

  it("registers a stock-identical read override only in planning mode and fails closed if registerTool is unavailable", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });
    const ordinaryHarness = await createGuardTestHarness({
      cwd: fixture.cwd,
      bindOverrides: { packageDir: fixture.packageDir },
    });
    planningGuardSuite.trackSession(ordinaryHarness.session);
    expect(ordinaryHarness.ext.registerTool).not.toHaveBeenCalled();

    const planningBundle = await createPlanningHarness({ fixture });
    expect(planningBundle.harness.ext.registerTool).toHaveBeenCalledTimes(1);
    const registeredRead =
      planningBundle.harness.ext.registeredTools.get("read");
    const stockRead = createReadToolDefinition(fixture.cwd);
    expect(registeredRead).toBeDefined();
    expect(registeredRead?.name).toBe(stockRead.name);
    expect(registeredRead?.label).toBe(stockRead.label);
    expect(registeredRead?.description).toBe(stockRead.description);
    expect(registeredRead?.promptSnippet).toBe(stockRead.promptSnippet);
    expect(registeredRead?.promptGuidelines).toEqual(
      stockRead.promptGuidelines,
    );
    expect(registeredRead?.parameters).toEqual(stockRead.parameters);
    expect(registeredRead?.outputSchema).toEqual(stockRead.outputSchema);
    expect(registeredRead?.constrainedSampling).toEqual(
      stockRead.constrainedSampling,
    );

    const { session } = await createReadyGuardSession();
    planningGuardSuite.trackSession(session);
    const extWithoutRegister = createGuardTestExtension();
    Reflect.deleteProperty(extWithoutRegister.pi, "registerTool");
    expect(() => {
      bindGuards({
        pi: extWithoutRegister.pi,
        session,
        packageDir: fixture.packageDir,
        planning: {
          runId: PLANNING_TEST_RUN_ID,
          correlation: PLANNING_TEST_CORRELATION,
          launchCwd: fixture.cwd,
        },
      });
    }).toThrow(/registerTool/i);
  });
});
