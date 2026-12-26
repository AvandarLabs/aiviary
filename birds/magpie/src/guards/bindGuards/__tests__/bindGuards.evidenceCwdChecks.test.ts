import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  makeBeforeSettleEvent,
  makeOkBashResult,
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

describe("bindGuards evidence live cwd switches during check passes", () => {
  it("refuses real runChecks execution via bindGuards when cwd switches during held approval", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "bind-held-approval-alien");
    await mkdir(alienDir, { recursive: true });
    const confirmEntered = createDeferred<void>();
    const confirmRelease = createDeferred<boolean>();
    const bashExecute = vi.fn(async () => {
      return makeOkBashResult();
    });

    const harness = await createGuardTestHarness({
      mode: "tui",
      cwd: fixture.cwd,
      hasUI: true,
      confirm: async () => {
        confirmEntered.resolve();
        return confirmRelease.promise;
      },
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        authorizeFn: async (authOptions) => {
          const allowed = await authOptions.ctx.ui.confirm("confirm", "check");
          return allowed
            ? {
                block: false,
                revalidate: async () => {
                  return { ok: true };
                },
              }
            : { block: true, reason: "denied" };
        },
        captureFn: capture,
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return { execute: bashExecute };
        },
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
    const startPromise = harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    await confirmEntered.promise;
    harness.ctxHandle.ctx["cwd"] = alienDir;
    confirmRelease.resolve(true);
    await startPromise;

    expect(bashExecute).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("refuses check 2 in real runChecks via bindGuards when cwd switches between two checks", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "bind-between-checks-alien");
    await mkdir(alienDir, { recursive: true });
    const authorizeSpy = vi.fn(async () => {
      return {
        block: false as const,
        revalidate: async () => {
          return { ok: true as const };
        },
      };
    });
    const bashExecute = vi.fn(async () => {
      harness.ctxHandle.ctx["cwd"] = alienDir;
      return makeOkBashResult();
    });

    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        authorizeFn: authorizeSpy,
        captureFn: capture,
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return { execute: bashExecute };
        },
        readChecks: async () => {
          return {
            selection: mustDeclareChecks([
              { id: "first", command: "pnpm lint" },
              { id: "second", command: "pnpm test" },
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

    expect(authorizeSpy).toHaveBeenCalledTimes(1);
    expect(bashExecute).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("I5c: cwd switch during the last baseline check prevents baselineComplete and aborts before chat on first start", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "last-baseline-alien");
    await mkdir(alienDir, { recursive: true });
    let completionCalls = 0;

    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: async (passOptions) => {
          if (passOptions.phase === "baseline") {
            const pass = await recordSyntheticPass({
              passOptions,
              exitCodes: [0],
            });
            harness.ctxHandle.ctx["cwd"] = alienDir;
            return pass;
          }
          completionCalls += 1;
          return recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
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
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    expect(completionCalls).toBe(0);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("refuses mid-run cwd switch before completion checks and settles unverified", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      baselineExits: [0],
      advanceTo: "agent_start",
    });
    const alienDir = join(run.fixture.outsideDir, "mid-run-alien");
    await mkdir(alienDir, { recursive: true });
    expect(run.runChecksSpy).toHaveBeenCalledTimes(1);

    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    const reply = await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    expect(reply).toBeUndefined();
    expect(run.runChecksSpy).toHaveBeenCalledTimes(1);

    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("rejects completion candidate when cwd switches during completion pass", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "completion-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: async (passOptions) => {
          const pass = await recordSyntheticPass({
            passOptions,
            exitCodes: [0],
          });
          if (passOptions.phase === "completion") {
            harness.ctxHandle.ctx["cwd"] = alienDir;
          }
          return pass;
        },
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
    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "launch working directory",
    );
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });
});
