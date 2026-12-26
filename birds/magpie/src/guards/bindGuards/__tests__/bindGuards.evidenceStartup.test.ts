import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import { parseChecks } from "../../evidence/declarations/declarationsHelpers.ts";
import { openLedger } from "../../evidence/ledger/ledgerHelpers.ts";
import type { Pass, PassOptions } from "../../evidence/runChecks/runChecks.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  makeBeforeSettleEvent,
  mustDeclareChecks,
  recordSyntheticPass,
  setupDeclaredRunFixture,
} from "./bindGuardsEvidenceTestHelpers.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
} from "./bindGuardsTestHelpers.ts";
import { emitTurnWithTools } from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence startup and baseline ownership", () => {
  it("shares one baseline capture across concurrent starts, tolerates nonzero baseline, shares checkpoint with mutations, and never recaptures", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const selection = mustDeclareChecks([
      { id: "unit", command: "pnpm test" },
      { id: "types", command: "pnpm type-check" },
    ]);
    const launchCwd = await realpath(fixture.cwd);
    const captureDeferred = createDeferred<Checkpoint>();
    const captureSpy = vi.fn(async () => {
      return captureDeferred.promise;
    });
    const readChecks = vi.fn(async () => {
      return { selection, launchCwd };
    });
    const runChecksSpy = vi.fn(async (passOptions: Readonly<PassOptions>) => {
      return recordSyntheticPass({
        passOptions,
        exitCodes: passOptions.phase === "baseline" ? [1, 0] : [0, 0],
      });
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
        readChecks,
        runChecksFn: runChecksSpy,
        openLedgerFn: openLedger,
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
    expect(readChecks).toHaveBeenCalledTimes(1);

    let firstResolved = false;
    let secondResolved = false;
    const firstStart = harness.ext
      .emit("agent_start", { type: "agent_start" }, harness.ctxHandle.ctx)
      .then(() => {
        firstResolved = true;
      });
    const secondStart = harness.ext
      .emit("agent_start", { type: "agent_start" }, harness.ctxHandle.ctx)
      .then(() => {
        secondResolved = true;
      });

    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(firstResolved).toBe(false);
    expect(secondResolved).toBe(false);

    const realWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    captureDeferred.resolve(await capture(realWorkspace));
    await Promise.all([firstStart, secondStart]);

    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(runChecksSpy).toHaveBeenCalledTimes(1);
    expect(runChecksSpy.mock.calls[0]?.[0].phase).toBe("baseline");
    expect(runChecksSpy.mock.calls[0]?.[0].attempt).toBe(0);
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    const mutationCall: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "write-app-1",
      toolName: "write",
      input: { path: "app.txt", content: "v2\n" },
    };
    const outcomes = await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 0,
      toolCalls: [mutationCall],
    });
    expect(outcomes).toEqual([undefined]);
    expect(captureSpy).toHaveBeenCalledTimes(1);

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
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(runChecksSpy).toHaveBeenCalledTimes(1);
    expect(readChecks).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
  });

  it("aborts before work without forcing capture on explicit invalid declaration", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const captureSpy = vi.fn(capture);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: captureSpy,
        readChecks: async () => {
          return { selection: parseChecks("[]"), launchCwd };
        },
      },
    });
    suite.trackSession(harness.session);
    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("aborts before work without forcing capture when readChecks rejects", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const captureSpy = vi.fn(capture);
    const readChecks = vi.fn(async () => {
      throw new Error("flag read exploded");
    });
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: captureSpy,
        readChecks,
      },
    });
    suite.trackSession(harness.session);
    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(readChecks).toHaveBeenCalledTimes(1);
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("aborts before work without forcing capture on initial alien cwd", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const alienDir = join(fixture.outsideDir, "alien-cwd");
    await mkdir(alienDir, { recursive: true });
    const launchCwd = await realpath(fixture.cwd);
    const captureSpy = vi.fn(capture);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: alienDir,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: captureSpy,
        readChecks: async () => {
          return {
            selection: mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(harness.session);
    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("never forces capture or aborts when checks are omitted", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const captureSpy = vi.fn(capture);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: captureSpy,
        readChecks: async () => {
          return { selection: parseChecks(undefined), launchCwd };
        },
      },
    });
    suite.trackSession(harness.session);
    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
  });

  it("aborts before work when baseline pass is unavailable or unstable", async () => {
    const incompleteBaselineSpy = vi.fn(
      async (passOptions: Readonly<PassOptions>): Promise<Pass> => {
        return {
          complete: false,
          phase: passOptions.phase,
          attempt: passOptions.attempt,
          failureKind: "drift",
          reason: "Workspace changed during baseline.",
          results: [],
        };
      },
    );
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "agent_start",
      bindOverrides: { runChecksFn: incompleteBaselineSpy },
    });
    expect(incompleteBaselineSpy).toHaveBeenCalledTimes(1);
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("wires agent_before_settle repair continuations, preserves counters, and invalidates candidates on turn_start", async () => {
    let completionCalls = 0;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "agent_start",
      bindOverrides: {
        runChecksFn: async (passOptions) => {
          if (passOptions.phase === "baseline") {
            return recordSyntheticPass({ passOptions, exitCodes: [1] });
          }
          completionCalls += 1;
          return recordSyntheticPass({
            passOptions,
            exitCodes: completionCalls < 3 ? [2] : [0],
          });
        },
      },
    });

    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    expect(
      await run.harness.ext.emit(
        "agent_before_settle",
        makeBeforeSettleEvent(),
        run.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ continue: true });

    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 1,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    expect(
      await run.harness.ext.emit(
        "agent_before_settle",
        makeBeforeSettleEvent(),
        run.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ continue: true });

    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 2,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    expect(
      await run.harness.ext.emit(
        "agent_before_settle",
        makeBeforeSettleEvent(),
        run.harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(completionCalls).toBe(3);

    await run.harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 3, timestamp: 0 },
      run.harness.ctxHandle.ctx,
    );
    expect(
      await run.harness.ext.emit(
        "agent_before_settle",
        makeBeforeSettleEvent(),
        run.harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(completionCalls).toBe(3);
  });
});
