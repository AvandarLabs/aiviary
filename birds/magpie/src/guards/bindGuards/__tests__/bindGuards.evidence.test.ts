import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  AgentSession,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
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
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import {
  MAGPIE_CHECKS_FIX_EXAMPLE,
  parseChecks,
} from "../../evidence/declarations.ts";
import { isFresh, openLedger, readEvidence } from "../../evidence/ledger.ts";
import {
  runChecks,
  type CreateBashToolFunction,
  type Pass,
  type PassOptions,
} from "../../evidence/runChecks.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import { observeAgentSessionAbort } from "../sessionAbortObserverHelpers.ts";
import {
  makeBeforeSettleEvent,
  mustDeclareChecks,
  recordSyntheticPass,
  setupDeclaredRunFixture,
} from "./bindGuardsEvidenceTestHelpers.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  emitTurnWithTools,
} from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Sleeps briefly to verify a promise stays pending before release. */
function _waitBriefTick(): Promise<void> {
  return new Promise<void>((resolveTick) => {
    setTimeout(resolveTick, 25);
  });
}

/** Builds a resolved exit-0 bash stub for real `runChecks` binding tests. */
function _makeOkBashResult() {
  return {
    content: [{ type: "text" as const, text: "ok" }],
    details: undefined,
    structuredContent: {
      output: "ok",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.1,
    },
  };
}

describe("bindGuards M5 baseline ownership and boundary gating", () => {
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

  it("M3: ledger Run row records wall-clock startedAt captured at M4 run creation before slow capture", async () => {
    const runCreatedIso = "2026-12-21T10:00:00.000Z";
    const postCaptureIso = "2026-12-21T10:05:30.000Z";
    let currentWallIso = runCreatedIso;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      baselineExits: [0],
      completionExits: [0],
      bindOverrides: {
        wallClock: () => {
          return new Date(currentWallIso);
        },
        captureFn: async (workspace) => {
          currentWallIso = postCaptureIso;
          return capture(workspace);
        },
      },
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    const saved = await readEvidence(run.getLedger().ref);
    expect(saved.run.startedAt).toBe(runCreatedIso);
  });

  it("F4: non-serializable readChecks selection retains invalid state without caching a rejection", async () => {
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
          return {
            selection: {
              kind: "declared",
              checks: [{ id: "unit", command: BigInt(1) as unknown as string }],
              declarationDigest: "a".repeat(64),
            },
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(harness.session);

    await expect(
      harness.ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    await expect(
      harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].fix).toContain(
      MAGPIE_CHECKS_FIX_EXAMPLE,
    );
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "empty",
      makeLaunchCwd: () => {
        return "";
      },
    },
    {
      label: "NUL-bearing",
      makeLaunchCwd: (cwd: string) => {
        return `${cwd}\0bad`;
      },
    },
  ])(
    "Q3: $label launchCwd with valid checks stays declared and unverified without invalid-flag fix",
    async ({ makeLaunchCwd }) => {
      const fixture = await createSafetyTempFixture();
      suite.trackCleanup(fixture.cleanup);
      const captureSpy = vi.fn(capture);
      const harness = await createGuardTestHarness({
        mode: "print",
        cwd: fixture.cwd,
        bindOverrides: {
          packageDir: fixture.packageDir,
          captureFn: captureSpy,
          readChecks: async () => {
            return {
              selection: mustDeclareChecks([
                { id: "unit", command: "pnpm test" },
              ]),
              launchCwd: makeLaunchCwd(fixture.cwd),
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

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      const diagnostic = harness.reportError.mock.calls[0]?.[0];
      expect(diagnostic?.message).not.toContain("invalid --magpie-checks");
      expect(diagnostic?.fix).not.toContain(MAGPIE_CHECKS_FIX_EXAMPLE);
      expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves original before_agent_start wall-time timer across later agent_start", async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "session_start",
      baselineExits: [0],
      bindOverrides: {
        now: () => {
          return nowMs;
        },
      },
    });
    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    nowMs = 10_000;
    await run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    nowMs = WALL_BUDGET_MS;
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
  });

  it("catches unexpected runChecks throws inside hooks and settles unverified", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        runChecksFn: async () => {
          throw new Error("unexpected check runner crash");
        },
      },
    });
    await expect(
      run.harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        run.harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });
});

describe("bindGuards M5 live cwd and per-check admission (I5)", () => {
  it("Q2: cwd switch during held ensureWorkspace prevents checkpoint capture", async () => {
    const workspaceEntered = createDeferred<void>();
    const workspaceRelease = createDeferred<void>();
    const captureSpy = vi.fn(capture);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        createWorkspaceFn: async (workspaceOptions) => {
          workspaceEntered.resolve();
          await workspaceRelease.promise;
          return createWorkspace(workspaceOptions);
        },
        captureFn: captureSpy,
      },
    });
    const alienDir = join(run.fixture.outsideDir, "workspace-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await workspaceEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    workspaceRelease.resolve();
    await startPromise;

    expect(captureSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("F2a: cwd switch during held baseline capture prevents openLedger and runChecks", async () => {
    const captureEntered = createDeferred<void>();
    const captureRelease = createDeferred<Checkpoint>();
    const openLedgerSpy = vi.fn(openLedger);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        captureFn: async () => {
          captureEntered.resolve();
          return captureRelease.promise;
        },
        openLedgerFn: openLedgerSpy,
      },
    });
    const alienDir = join(run.fixture.outsideDir, "capture-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await captureEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    const realWorkspace = await createWorkspace({
      cwd: run.fixture.cwd,
      packageDir: run.fixture.packageDir,
    });
    captureRelease.resolve(await capture(realWorkspace));
    await startPromise;

    expect(openLedgerSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "launch working directory",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("F2b: cwd switch during held openLedger prevents runChecks and aborts unverified", async () => {
    const openEntered = createDeferred<void>();
    const openRelease = createDeferred<void>();
    const opened: Array<Awaited<ReturnType<typeof openLedger>>> = [];
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        openLedgerFn: async (runOptions) => {
          openEntered.resolve();
          await openRelease.promise;
          const ledger = await openLedger(runOptions);
          opened.push(ledger);
          return ledger;
        },
      },
    });
    const alienDir = join(run.fixture.outsideDir, "open-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await openEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    openRelease.resolve();
    await startPromise;

    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect((await readEvidence(opened[0]!.ref)).verdict).toBe("unverified");
  });

  it("F2c: wall-time expiry during held baseline capture skips openLedger and runChecks", async () => {
    let nowMs = 0;
    const captureEntered = createDeferred<void>();
    const captureRelease = createDeferred<Checkpoint>();
    const openLedgerSpy = vi.fn(openLedger);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        now: () => {
          return nowMs;
        },
        captureFn: async () => {
          captureEntered.resolve();
          return captureRelease.promise;
        },
        openLedgerFn: openLedgerSpy,
      },
    });
    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await captureEntered.promise;
    nowMs = WALL_BUDGET_MS;
    const realWorkspace = await createWorkspace({
      cwd: run.fixture.cwd,
      packageDir: run.fixture.packageDir,
    });
    captureRelease.resolve(await capture(realWorkspace));
    await startPromise;

    expect(openLedgerSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
  });

  it("I5a: real runChecks via bindGuards refuses check execution when cwd switches during held approval", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "bind-held-approval-alien");
    await mkdir(alienDir, { recursive: true });
    const confirmEntered = createDeferred<void>();
    const confirmRelease = createDeferred<boolean>();
    const bashExecute = vi.fn(async () => {
      return _makeOkBashResult();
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
        createBashToolFn: (() => {
          return { execute: bashExecute };
        }) as unknown as CreateBashToolFunction,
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

  it("I5b: real runChecks via bindGuards refuses check 2 when cwd switches between two checks", async () => {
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
      return _makeOkBashResult();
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
        createBashToolFn: (() => {
          return { execute: bashExecute };
        }) as unknown as CreateBashToolFunction,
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

describe("bindGuards M5 settlement liveness, cancellation, and final scans (C1, I1, I6)", () => {
  it("expiring the wall deadline during held settlement scan defeats provisional pass with a single M4 stop", async () => {
    vi.useFakeTimers();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "checks unverified",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("swapping session during held settlement scan suppresses reporting and leaves evidence closed and unusable", async () => {
    const owner = createSessionOwner();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      owner,
      holdOperation: "settlement-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    const replacement = suite.trackSession(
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
    await replacement.start();
    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.reportWarning).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.notify).not.toHaveBeenCalled();
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("C1a: advancing clock past wall deadline during held ledger.finish enforces M4 stop precedence and invalidates isFresh", async () => {
    vi.useFakeTimers();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "ledger-finish",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    run.holdFinishRelease.resolve();
    await settlePromise;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "checks unverified",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("C1b: changing a working file during held ledger.finish rejects verified publication and permanently invalidates isFresh", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "ledger-finish",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    await writeFile(
      join(run.fixture.cwd, "app.txt"),
      "drifted-during-finish\n",
      "utf8",
    );
    run.holdFinishRelease.resolve();
    await settlePromise;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "Checks unverified:",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);

    // Reverting the file never restores an invalidated publication.
    await writeFile(join(run.fixture.cwd, "app.txt"), "v1\n", "utf8");
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("C1c: replacing activeRun during held post-End gate suppresses late reporting, invalidates superseded isFresh, and lets Run 2 verify", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const run1Settle = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger(0).ref)).toBe(false);

    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await run1Settle;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.reportWarning).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.notify).not.toHaveBeenCalled();
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(await isFresh(run.getLedger(0).ref)).toBe(false);

    // Run 2 stays intact and publishes its own fresh verified ledger.
    await run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(run.harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger(1).ref)).toBe(true);
  });

  it("F3: replacing activeRun during held unverified ledger.finish suppresses late error reporting", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "agent_start",
      holdOperation: "ledger-finish",
    });
    const run1Settle = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    run.holdFinishRelease.resolve();
    await run1Settle;

    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
  });

  it("byte drift between agent_before_settle and agent_settled defeats provisional pass and invalidates isFresh", async () => {
    const run = await setupDeclaredRunFixture({ suite, mode: "print" });
    await writeFile(join(run.fixture.cwd, "app.txt"), "drifted\n", "utf8");
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("failing End fsync defeats provisional pass without appending a second End", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      failSyncOnCount: 4,
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("delivering aborted:true at agent_settled after provisional pass defeats certification", async () => {
    const run = await setupDeclaredRunFixture({ suite, mode: "print" });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("I1: AgentSession.prototype.abort during held pre-End scan writes unverified End, defeats certification, and restores prototype on shutdown", async () => {
    const originalAbort = AgentSession.prototype.abort;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "pre-end-scan",
    });
    expect(run.finishSpy).not.toHaveBeenCalled();
    expect(await isFresh(run.getLedger().ref)).toBe(false);

    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    const fakeSession = Object.assign(Object.create(AgentSession.prototype), {
      sessionManager: run.harness.ctxHandle.ctx["sessionManager"],
      _isAgentRunActive: false,
      _isBeforeSettle: false,
      abortRetry: () => {},
      abortCompaction: () => {},
      abortBranchSummary: () => {},
      agent: { abort: () => {} },
      waitForIdle: async () => {},
    }) as AgentSession;
    await fakeSession.abort();

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "aborted",
    );
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect((await readEvidence(run.getLedger().ref)).verdict).toBe(
      "unverified",
    );
    expect(await isFresh(run.getLedger().ref)).toBe(false);

    await run.harness.ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      run.harness.ctxHandle.ctx,
    );
    expect(AgentSession.prototype.abort).toBe(originalAbort);
  });

  it("I1: tampered manifest before agent_before_settle fails pre-settlement validation without writing a verified End", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "agent_start",
    });
    const manifestPath = join(
      run.getLedger().ref.checkpoint.directory,
      "manifest.json",
    );
    await writeFile(manifestPath, '{"corrupted":true}\n', "utf8");
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("I6a: stable exhausted red publishes failed End with safe IDs, ledger path, and one-shot failure", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "json",
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "unit", command: "pnpm test" },
      ],
      baselineExits: [0, 3],
      completionExits: [0, 3],
      advanceTo: "exhausted_red",
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    const diagnostic = run.harness.reportError.mock.calls[0]?.[0];
    expect(diagnostic?.message).toContain("unit (exit 3)");
    expect(diagnostic?.message).not.toContain(".; ");
    expect(diagnostic?.message).toContain("attempts=3");
    expect(diagnostic?.message).toContain("ledger.jsonl");
    expect(diagnostic?.fix).toContain("ledger.jsonl");
    expect(run.harness.ctxHandle.notify).not.toHaveBeenCalled();
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect((await readEvidence(run.getLedger().ref)).verdict).toBe("failed");
  });

  it("I6b: editing a file during pre-End scan of exhausted red publishes unverified with observed digest and exit 1", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "json",
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "unit", command: "pnpm test" },
      ],
      baselineExits: [0, 3],
      completionExits: [0, 3],
      advanceTo: "exhausted_red",
      holdOperation: "pre-end-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    const staleDigest = run.getLastCompletionDigest();
    await writeFile(
      join(run.fixture.cwd, "app.txt"),
      "edited-after-red\n",
      "utf8",
    );
    const driftedDigest = await run
      .getLedger()
      .ref.checkpoint.tree.scan(run.selection.declarationDigest);
    run.holdScanRelease.resolve(driftedDigest);
    await settlePromise;

    const saved = await readEvidence(run.getLedger().ref);
    expect(saved.verdict).toBe("unverified");
    expect(saved.finalDigest).toBe(driftedDigest);
    expect(saved.finalDigest).not.toBe(staleDigest);
    expect(saved.finalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.completions).toHaveLength(3);
    expect(saved.completions[2]?.[1]?.exitCode).toBe(3);
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "Checks unverified:",
    );
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "unit (exit 3)",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("I6c: switching cwd after exhausted red provisional finalization downgrades report to unverified and preserves nonzero exits", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "json",
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "unit", command: "pnpm test" },
      ],
      baselineExits: [0, 3],
      completionExits: [0, 3],
      advanceTo: "exhausted_red",
    });
    const alienDir = join(run.fixture.outsideDir, "red-settle-alien");
    await mkdir(alienDir, { recursive: true });
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );

    const saved = await readEvidence(run.getLedger().ref);
    expect(saved.completions[2]?.[1]?.exitCode).toBe(3);
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "Checks unverified:",
    );
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "unit (exit 3)",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
  });

  it("I6d: editing a file during held ledger.finish of an exhausted red pass downgrades report to unverified", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "json",
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "unit", command: "pnpm test" },
      ],
      baselineExits: [0, 3],
      completionExits: [0, 3],
      advanceTo: "exhausted_red",
      holdOperation: "ledger-finish",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    await writeFile(
      join(run.fixture.cwd, "app.txt"),
      "edited-during-red-finish\n",
      "utf8",
    );
    run.holdFinishRelease.resolve();
    await settlePromise;

    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "Checks unverified:",
    );
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "unit (exit 3)",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
  });

  it("C1: concurrent isFresh stays false while owner post-End gate is pending, then flips true on acceptance and false on rejection", async () => {
    const acceptedRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    // Provisional finish in agent_before_settle must not expose freshness yet.
    expect(await isFresh(acceptedRun.getLedger().ref)).toBe(false);

    const acceptSettle = acceptedRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      acceptedRun.harness.ctxHandle.ctx,
    );
    await acceptedRun.holdEntered.promise;
    expect(acceptedRun.finishSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(acceptedRun.getLedger().ref)).toBe(false);

    acceptedRun.holdScanRelease.resolve(acceptedRun.getLastCompletionDigest());
    await acceptSettle;
    expect(acceptedRun.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(await isFresh(acceptedRun.getLedger().ref)).toBe(true);

    const rejectedRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    expect(await isFresh(rejectedRun.getLedger().ref)).toBe(false);
    const rejectSettle = rejectedRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      rejectedRun.harness.ctxHandle.ctx,
    );
    await rejectedRun.holdEntered.promise;
    expect(rejectedRun.finishSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(rejectedRun.getLedger().ref)).toBe(false);
    await writeFile(
      join(rejectedRun.fixture.cwd, "app.txt"),
      "drifted-during-post-end-gate\n",
      "utf8",
    );
    rejectedRun.holdScanRelease.resolve("b".repeat(64));
    await rejectSettle;
    expect(rejectedRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(rejectedRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(rejectedRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(rejectedRun.getLedger().ref)).toBe(false);
  });

  it("Important #2: removing ledger, retained spill, or replacing manifest while post-End scan is pending defeats verified reporting and sets one-shot exit 1", async () => {
    // 1. Removing ledger.jsonl during pending post-End scan.
    const ledgerLossRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    const ledgerLossSettle = ledgerLossRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ledgerLossRun.harness.ctxHandle.ctx,
    );
    await ledgerLossRun.holdEntered.promise;
    expect(ledgerLossRun.finishSpy).toHaveBeenCalledTimes(1);
    await unlink(ledgerLossRun.getLedger().path);
    ledgerLossRun.holdScanRelease.resolve(
      ledgerLossRun.getLastCompletionDigest(),
    );
    await ledgerLossSettle;
    expect(ledgerLossRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(ledgerLossRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      ledgerLossRun.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("Checks unverified:");
    expect(ledgerLossRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(ledgerLossRun.getLedger().ref)).toBe(false);

    // 2. Removing a required retained spill during pending post-End scan.
    let spillAbsPath = "";
    let spillCompletionDigest = "";
    const spillLossRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
      bindOverrides: {
        runChecksFn: async (passOptions) => {
          const digest = await passOptions.run.checkpoint.tree.scan(
            passOptions.run.selection.declarationDigest,
          );
          if (passOptions.phase === "baseline") {
            const row = {
              phase: "baseline" as const,
              attempt: 0,
              id: "unit",
              recordedAt: new Date().toISOString(),
              durationMs: 10,
              beforeDigest: digest,
              afterDigest: digest,
              exitCode: 1,
              tail: "baseline fail",
              truncated: false,
              spill: { status: "none" as const },
            };
            await passOptions.ledger.append(row);
            return {
              complete: true,
              phase: "baseline",
              attempt: 0,
              digest,
              results: [row],
            };
          }
          spillCompletionDigest = digest;
          const spillsDir = join(
            passOptions.run.checkpoint.directory,
            "spills",
          );
          await mkdir(spillsDir, { mode: 0o700, recursive: true });
          const spillRel = "spills/bash-aaaabbbbccccddddeeeeffff00001111.log";
          spillAbsPath = join(passOptions.run.checkpoint.directory, spillRel);
          const spillBytes = Buffer.from("completion full output\n", "utf8");
          await writeFile(spillAbsPath, spillBytes, { mode: 0o600 });
          await chmod(spillAbsPath, 0o600);
          const spillStats = await lstat(spillAbsPath, { bigint: true });
          const row = {
            phase: "completion" as const,
            attempt: passOptions.attempt,
            id: "unit",
            recordedAt: new Date().toISOString(),
            durationMs: 12,
            beforeDigest: digest,
            afterDigest: digest,
            exitCode: 0,
            tail: "ok",
            truncated: true,
            spill: {
              status: "retained" as const,
              path: spillRel,
              identity: {
                dev: spillStats.dev.toString(10),
                ino: spillStats.ino.toString(10),
              },
              byteLength: spillBytes.byteLength,
              sha256: createHash("sha256").update(spillBytes).digest("hex"),
            },
          };
          await passOptions.ledger.append(row);
          return {
            complete: true,
            phase: "completion",
            attempt: passOptions.attempt,
            digest,
            results: [row],
          };
        },
      },
    });
    const spillLossSettle = spillLossRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      spillLossRun.harness.ctxHandle.ctx,
    );
    await spillLossRun.holdEntered.promise;
    expect(spillLossRun.finishSpy).toHaveBeenCalledTimes(1);
    await unlink(spillAbsPath);
    spillLossRun.holdScanRelease.resolve(spillCompletionDigest);
    await spillLossSettle;
    expect(spillLossRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(spillLossRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      spillLossRun.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("Checks unverified:");
    expect(spillLossRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(spillLossRun.getLedger().ref)).toBe(false);

    // 3. Replacing manifest.json with a new inode during pending post-End scan.
    const manifestSwapRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    const manifestSwapSettle = manifestSwapRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      manifestSwapRun.harness.ctxHandle.ctx,
    );
    await manifestSwapRun.holdEntered.promise;
    expect(manifestSwapRun.finishSpy).toHaveBeenCalledTimes(1);
    const manifestPath = join(
      manifestSwapRun.getLedger().ref.checkpoint.directory,
      "manifest.json",
    );
    const replacementPath = `${manifestPath}.copy`;
    const manifestBytes = await readFile(manifestPath);
    await writeFile(replacementPath, manifestBytes, { mode: 0o600 });
    await chmod(replacementPath, 0o600);
    await rename(replacementPath, manifestPath);
    manifestSwapRun.holdScanRelease.resolve(
      manifestSwapRun.getLastCompletionDigest(),
    );
    await manifestSwapSettle;
    expect(manifestSwapRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(manifestSwapRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(manifestSwapRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(manifestSwapRun.getLedger().ref)).toBe(false);
  });

  it("Review3 #3: persistent same-length in-place mutation of ledger, manifest, or retained spill during post-End wait defeats verified reporting and sets exit 1", async () => {
    const mutateSameLengthInPlace = async (filePath: string): Promise<void> => {
      const before = await lstat(filePath);
      const original = await readFile(filePath);
      const handle = await open(filePath, "r+");
      try {
        const replacement = Buffer.from([original[0] === 0x7b ? 0x20 : 0x7b]);
        await handle.write(replacement, 0, 1, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await utimes(filePath, before.atime, before.mtime);
    };

    // 1. Same-length in-place ledger.jsonl mutation during post-End scan.
    const ledgerMutRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    const ledgerMutSettle = ledgerMutRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ledgerMutRun.harness.ctxHandle.ctx,
    );
    await ledgerMutRun.holdEntered.promise;
    await mutateSameLengthInPlace(ledgerMutRun.getLedger().path);
    ledgerMutRun.holdScanRelease.resolve(
      ledgerMutRun.getLastCompletionDigest(),
    );
    await ledgerMutSettle;
    expect(ledgerMutRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(ledgerMutRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(ledgerMutRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(ledgerMutRun.getLedger().ref)).toBe(false);

    // 2. Same-length in-place manifest.json mutation during post-End scan.
    const manifestMutRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
    });
    const manifestMutSettle = manifestMutRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      manifestMutRun.harness.ctxHandle.ctx,
    );
    await manifestMutRun.holdEntered.promise;
    await mutateSameLengthInPlace(
      join(
        manifestMutRun.getLedger().ref.checkpoint.directory,
        "manifest.json",
      ),
    );
    manifestMutRun.holdScanRelease.resolve(
      manifestMutRun.getLastCompletionDigest(),
    );
    await manifestMutSettle;
    expect(manifestMutRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(manifestMutRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(manifestMutRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(manifestMutRun.getLedger().ref)).toBe(false);

    // 3. Same-length in-place retained spill mutation during post-End scan.
    let spillAbsPath = "";
    let spillDigest = "";
    const spillMutRun = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "settlement-scan",
      bindOverrides: {
        runChecksFn: async (passOptions) => {
          const digest = await passOptions.run.checkpoint.tree.scan(
            passOptions.run.selection.declarationDigest,
          );
          if (passOptions.phase === "baseline") {
            const row = {
              phase: "baseline" as const,
              attempt: 0,
              id: "unit",
              recordedAt: new Date().toISOString(),
              durationMs: 10,
              beforeDigest: digest,
              afterDigest: digest,
              exitCode: 1,
              tail: "fail",
              truncated: false,
              spill: { status: "none" as const },
            };
            await passOptions.ledger.append(row);
            return {
              complete: true,
              phase: "baseline",
              attempt: 0,
              digest,
              results: [row],
            };
          }
          spillDigest = digest;
          const spillsDir = join(
            passOptions.run.checkpoint.directory,
            "spills",
          );
          await mkdir(spillsDir, { mode: 0o700, recursive: true });
          const spillRel = "spills/bash-99998888777766665555444433332222.log";
          spillAbsPath = join(passOptions.run.checkpoint.directory, spillRel);
          const spillBytes = Buffer.from("verified spill payload\n", "utf8");
          await writeFile(spillAbsPath, spillBytes, { mode: 0o600 });
          await chmod(spillAbsPath, 0o600);
          const spillStats = await lstat(spillAbsPath, { bigint: true });
          const row = {
            phase: "completion" as const,
            attempt: passOptions.attempt,
            id: "unit",
            recordedAt: new Date().toISOString(),
            durationMs: 12,
            beforeDigest: digest,
            afterDigest: digest,
            exitCode: 0,
            tail: "ok",
            truncated: true,
            spill: {
              status: "retained" as const,
              path: spillRel,
              identity: {
                dev: spillStats.dev.toString(10),
                ino: spillStats.ino.toString(10),
              },
              byteLength: spillBytes.byteLength,
              sha256: createHash("sha256").update(spillBytes).digest("hex"),
            },
          };
          await passOptions.ledger.append(row);
          return {
            complete: true,
            phase: "completion",
            attempt: passOptions.attempt,
            digest,
            results: [row],
          };
        },
      },
    });
    const spillMutSettle = spillMutRun.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      spillMutRun.harness.ctxHandle.ctx,
    );
    await spillMutRun.holdEntered.promise;
    await mutateSameLengthInPlace(spillAbsPath);
    spillMutRun.holdScanRelease.resolve(spillDigest);
    await spillMutSettle;
    expect(spillMutRun.harness.reportSuccess).not.toHaveBeenCalled();
    expect(spillMutRun.harness.reportError).toHaveBeenCalledTimes(1);
    expect(spillMutRun.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(spillMutRun.getLedger().ref)).toBe(false);
  });

  it("Review3 #2: keeps ledger writable across agent_before_settle so a follow-up turn records completion attempt 2 in the same ledger", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "provisional_green",
    });
    // End must NOT be written or latched during agent_before_settle.
    expect(run.finishSpy).not.toHaveBeenCalled();

    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 1,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    expect(run.finishSpy).not.toHaveBeenCalled();

    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError).not.toHaveBeenCalled();
    const saved = await readEvidence(run.getLedger().ref);
    expect(saved.verdict).toBe("verified");
    expect(saved.completions).toHaveLength(2);
    expect(saved.end.finalAttempt).toBe(2);
    expect(saved.end.repairs).toBe(0);
    expect(await isFresh(run.getLedger().ref)).toBe(true);
  });

  it("Review3 #4: mutating ctx.cwd while verifyPublishedArtifacts is held defeats verified reporting and invalidates publication", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      holdOperation: "verify-artifacts",
    });
    const alienDir = join(run.fixture.outsideDir, "artifact-wait-alien");
    await mkdir(alienDir, { recursive: true });

    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    run.holdArtifactsRelease.resolve();
    await settlePromise;

    expect(run.invalidatePublicationSpy).toHaveBeenCalled();
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "launch working directory",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("Review3 #1: AgentSession.prototype.abort during held verifyPublishedArtifacts defeats verified reporting even when agent_settled carries aborted:false", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "verify-artifacts",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    const fakeSession = Object.assign(Object.create(AgentSession.prototype), {
      sessionManager: run.harness.ctxHandle.ctx["sessionManager"],
      _isAgentRunActive: false,
      _isBeforeSettle: false,
      abortRetry: () => {},
      abortCompaction: () => {},
      abortBranchSummary: () => {},
      agent: { abort: () => {} },
      waitForIdle: async () => {},
    }) as AgentSession;
    await fakeSession.abort();

    run.holdArtifactsRelease.resolve();
    await settlePromise;

    expect(run.invalidatePublicationSpy).toHaveBeenCalled();
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "aborted",
    );
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("Review3 #1b: AgentSession.prototype.abort during held post-End settlement-scan defeats verified reporting and invalidates isFresh", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    const fakeSession = Object.assign(Object.create(AgentSession.prototype), {
      sessionManager: run.harness.ctxHandle.ctx["sessionManager"],
      _isAgentRunActive: false,
      _isBeforeSettle: false,
      abortRetry: () => {},
      abortCompaction: () => {},
      abortBranchSummary: () => {},
      agent: { abort: () => {} },
      waitForIdle: async () => {},
    }) as AgentSession;
    await fakeSession.abort();

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;

    expect(run.invalidatePublicationSpy).toHaveBeenCalled();
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "aborted",
    );
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("Review4 #1: matching session abort right after synchronous acceptance does not invalidate a frozen verified run", async () => {
    let accepted = false;
    let postAcceptAbortDone: Promise<unknown> | undefined;
    let openedLedger: Awaited<ReturnType<typeof openLedger>> | undefined;
    const invalidateSpy = vi.fn<() => void>();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      bindOverrides: {
        openLedgerFn: async (runOptions) => {
          const realLedger = await openLedger(runOptions);
          openedLedger = realLedger;
          return {
            ...realLedger,
            acceptPublication: () => {
              const result = realLedger.acceptPublication();
              accepted = result;
              if (result) {
                queueMicrotask(() => {
                  const fakeSession = Object.assign(
                    Object.create(AgentSession.prototype),
                    {
                      sessionManager:
                        run.harness.ctxHandle.ctx["sessionManager"],
                      _isAgentRunActive: false,
                      _isBeforeSettle: false,
                      abortRetry: () => {},
                      abortCompaction: () => {},
                      abortBranchSummary: () => {},
                      agent: { abort: () => {} },
                      waitForIdle: async () => {},
                    },
                  ) as AgentSession;
                  postAcceptAbortDone = fakeSession.abort();
                });
              }
              return result;
            },
            invalidatePublication: () => {
              invalidateSpy();
              realLedger.invalidatePublication();
            },
          };
        },
      },
    });

    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(postAcceptAbortDone).toBeDefined();
    await postAcceptAbortDone;

    expect(accepted).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(await isFresh(openedLedger!.ref)).toBe(true);
  });

  it("Review4 Minor #1: observeAgentSessionAbort preserves later delegating wrappers on teardown and reuses the record on re-subscription", async () => {
    const originalAbort = AgentSession.prototype.abort;
    const observerSymbol = Symbol.for("avandar.magpie.sessionAbortObserver.v1");
    const sessionManager = { id: "foreign-wrapper-sm" };
    const makeFakeSession = (): AgentSession => {
      return Object.assign(Object.create(AgentSession.prototype), {
        sessionManager,
        _isAgentRunActive: false,
        _isBeforeSettle: false,
        abortRetry: () => {},
        abortCompaction: () => {},
        abortBranchSummary: () => {},
        agent: { abort: () => {} },
        waitForIdle: async () => {},
      }) as AgentSession;
    };

    try {
      let observerACalls = 0;
      let observerBCalls = 0;
      let observerCCalls = 0;
      let foreignCalls = 0;

      const unsubA = observeAgentSessionAbort({
        getSessionManager: () => {
          return sessionManager;
        },
        onAbort: () => {
          observerACalls += 1;
        },
      });
      const installedWrapper = AgentSession.prototype.abort;
      expect(installedWrapper).not.toBe(originalAbort);

      const unsubB = observeAgentSessionAbort({
        getSessionManager: () => {
          return sessionManager;
        },
        onAbort: () => {
          observerBCalls += 1;
        },
      });
      expect(AgentSession.prototype.abort).toBe(installedWrapper);

      // Another extension wraps AgentSession.prototype.abort after Magpie.
      const foreignWrapper = function foreignDelegatedAbort(
        this: AgentSession,
      ): Promise<void> {
        foreignCalls += 1;
        return installedWrapper.call(this);
      };
      AgentSession.prototype.abort = foreignWrapper;

      // Final unsubscribe must leave the foreign wrapper intact.
      unsubA();
      unsubB();
      expect(AgentSession.prototype.abort).toBe(foreignWrapper);

      await makeFakeSession().abort();
      expect(foreignCalls).toBe(1);
      expect(observerACalls).toBe(0);
      expect(observerBCalls).toBe(0);

      // Re-subscription reuses existing record without stacking wrappers.
      const unsubC = observeAgentSessionAbort({
        getSessionManager: () => {
          return sessionManager;
        },
        onAbort: () => {
          observerCCalls += 1;
        },
      });
      expect(AgentSession.prototype.abort).toBe(foreignWrapper);

      await makeFakeSession().abort();
      expect(foreignCalls).toBe(2);
      expect(observerCCalls).toBe(1);

      unsubC();
      expect(AgentSession.prototype.abort).toBe(foreignWrapper);

      await makeFakeSession().abort();
      expect(foreignCalls).toBe(3);
      expect(observerCCalls).toBe(1);

      // Once foreign wrapper yields slot back, final unsubscribe restores it.
      AgentSession.prototype.abort = installedWrapper;
      const unsubD = observeAgentSessionAbort({
        getSessionManager: () => {
          return sessionManager;
        },
        onAbort: () => {},
      });
      unsubD();
      expect(AgentSession.prototype.abort).toBe(originalAbort);
    } finally {
      AgentSession.prototype.abort = originalAbort;
      Reflect.deleteProperty(AgentSession.prototype, observerSymbol);
    }
  });

  it("Minor #1 (I6): preserves exhausted-red check IDs and nonzero exits when cwd drifts during pre-End settlement scan", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "json",
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "unit", command: "pnpm test" },
      ],
      baselineExits: [0, 3],
      completionExits: [0, 3],
      advanceTo: "exhausted_red",
      holdOperation: "pre-end-scan",
    });
    const alienDir = join(run.fixture.outsideDir, "pre-settle-red-alien");
    await mkdir(alienDir, { recursive: true });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;

    const saved = await readEvidence(run.getLedger().ref);
    expect(saved.verdict).toBe("unverified");
    expect(saved.finalDigest).toBe("unknown");
    expect(saved.completions[2]?.[1]?.exitCode).toBe(3);
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    const message = run.harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("Checks unverified:");
    expect(message).toContain("launch working directory");
    expect(message).toContain("unit (exit 3)");
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });
});

describe("bindGuards M5 lifecycle, precedence, reporting, and teardown", () => {
  it("skipped completion boundary yields unverified, never success", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      baselineExits: [0],
      advanceTo: "agent_start",
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
  });

  it("duplicate settlement publishes once, closes once, and keeps fresh RPC prompt usable", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const firstSettle = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    const secondSettle = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;
    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await Promise.all([firstSettle, secondSettle]);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );

    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(run.harness.reportSuccess.mock.calls[0]?.[0]).toContain(
      run.getLastCompletionDigest(),
    );
    expect(run.harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(run.finishSpy).toHaveBeenCalledTimes(1);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect((await readEvidence(run.getLedger(0).ref)).verdict).toBe("verified");
    expect(await isFresh(run.getLedger(0).ref)).toBe(true);

    // Fresh RPC run starts cleanly with a second verified ledger.
    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(2);
    expect(run.closeSpy).toHaveBeenCalledTimes(2);
    expect(await isFresh(run.getLedger(1).ref)).toBe(true);
  });

  it("shutdown during held completion check cancels check signal immediately, closes once, and leaks no timer", async () => {
    vi.useFakeTimers();
    const activeGuardTimers = new Set<object>();
    const trackedClock = {
      setTimeout: (callback: () => void, delayMs: number) => {
        const token = {};
        const handle = globalThis.setTimeout(() => {
          activeGuardTimers.delete(token);
          callback();
        }, delayMs);
        activeGuardTimers.add(token);
        return { token, handle };
      },
      clearTimeout: (entry: unknown) => {
        const record = entry as {
          token: object;
          handle: ReturnType<typeof setTimeout>;
        };
        activeGuardTimers.delete(record.token);
        globalThis.clearTimeout(record.handle);
      },
    };
    let capturedCheckSignal: AbortSignal | undefined;
    const checkStarted = createDeferred<void>();
    const heldCheckDeferred = createDeferred<Pass>();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "session_start",
      bindOverrides: {
        clock: trackedClock,
        runChecksFn: async (passOptions) => {
          if (passOptions.phase === "baseline") {
            return recordSyntheticPass({ passOptions, exitCodes: [1] });
          }
          capturedCheckSignal = passOptions.signal;
          checkStarted.resolve();
          passOptions.signal?.addEventListener(
            "abort",
            () => {
              heldCheckDeferred.resolve({
                complete: false,
                phase: "completion",
                attempt: 1,
                failureKind: "aborted",
                reason: "Cancelled.",
                results: [],
              });
            },
            { once: true },
          );
          return heldCheckDeferred.promise;
        },
      },
    });
    run.harness.ctxHandle.setSignal(undefined);
    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    expect(activeGuardTimers.size).toBe(1);
    await run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });

    const pendingBoundary = run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await checkStarted.promise;
    expect(capturedCheckSignal?.aborted).toBe(false);

    await run.harness.ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      run.harness.ctxHandle.ctx,
    );
    expect(capturedCheckSignal?.aborted).toBe(true);
    expect(activeGuardTimers.size).toBe(0);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    await pendingBoundary;
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.notify).not.toHaveBeenCalled();
    await expect(readEvidence(run.getLedger().ref)).rejects.toThrow();
  });

  it("F1a: session_shutdown awaits async ledger.close even after session.dispose fires session.signal abort first", async () => {
    const closeStarted = createDeferred<void>();
    const closeRelease = createDeferred<void>();
    let closeFinished = false;
    const closeSpy = vi.fn<() => Promise<void>>();
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "agent_start",
      bindOverrides: {
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          return {
            ...opened,
            close: async () => {
              closeSpy();
              closeStarted.resolve();
              await closeRelease.promise;
              await opened.close();
              closeFinished = true;
            },
          };
        },
      },
    });
    const shutdownHandler = run.harness.ext.handlers.get("session_shutdown");
    expect(shutdownHandler).toBeDefined();

    await run.harness.session.dispose();
    await closeStarted.promise;

    let shutdownResolved = false;
    const shutdownPromise = Promise.resolve(
      shutdownHandler?.(
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      ),
    ).then(() => {
      shutdownResolved = true;
    });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(closeFinished).toBe(false);

    closeRelease.resolve();
    await shutdownPromise;
    expect(closeFinished).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("F1b: session_shutdown drains an abort-responsive in-flight check before resolving", async () => {
    const checkStarted = createDeferred<void>();
    const checkFinishGate = createDeferred<void>();
    let checkDrained = false;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "agent_start",
      bindOverrides: {
        runChecksFn: async (passOptions) => {
          if (passOptions.phase === "baseline") {
            return recordSyntheticPass({ passOptions, exitCodes: [1] });
          }
          checkStarted.resolve();
          await new Promise<void>((resolveAbort) => {
            if (passOptions.signal?.aborted) {
              resolveAbort();
              return;
            }
            passOptions.signal?.addEventListener(
              "abort",
              () => {
                resolveAbort();
              },
              { once: true },
            );
          });
          await checkFinishGate.promise;
          checkDrained = true;
          return {
            complete: false,
            phase: "completion",
            attempt: passOptions.attempt,
            failureKind: "aborted",
            reason: "Cancelled.",
            results: [],
          };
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

    const pendingBoundary = run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await checkStarted.promise;

    let shutdownResolved = false;
    const shutdownPromise = run.harness.ext
      .emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      )
      .then(() => {
        shutdownResolved = true;
      });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(checkDrained).toBe(false);

    checkFinishGate.resolve();
    await shutdownPromise;
    await pendingBoundary;
    expect(checkDrained).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
  });

  it("F1b: session_shutdown closes a late openLedger handle before resolving", async () => {
    const openEntered = createDeferred<void>();
    const openRelease = createDeferred<void>();
    const lateCloseSpy = vi.fn<() => Promise<void>>();
    let lateLedgerClosed = false;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "session_start",
      bindOverrides: {
        openLedgerFn: async (runOptions) => {
          openEntered.resolve();
          await openRelease.promise;
          const opened = await openLedger(runOptions);
          return {
            ...opened,
            close: async () => {
              lateCloseSpy();
              await opened.close();
              lateLedgerClosed = true;
            },
          };
        },
      },
    });

    const pendingStart = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await openEntered.promise;

    let shutdownResolved = false;
    const shutdownPromise = run.harness.ext
      .emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      )
      .then(() => {
        shutdownResolved = true;
      });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(lateLedgerClosed).toBe(false);

    openRelease.resolve();
    await shutdownPromise;
    await pendingStart;
    expect(lateLedgerClosed).toBe(true);
    expect(lateCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("Q1: session_shutdown drains held final settlement scan before resolving", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    let shutdownResolved = false;
    const shutdownPromise = run.harness.ext
      .emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      )
      .then(() => {
        shutdownResolved = true;
      });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await Promise.all([shutdownPromise, settlePromise]);
    expect(shutdownResolved).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
  });

  it("Q1: session_shutdown drains held single-pass ledger.finish with at most one read open", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "ledger-finish",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    let shutdownResolved = false;
    const shutdownPromise = run.harness.ext
      .emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      )
      .then(() => {
        shutdownResolved = true;
      });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdFinishRelease.resolve();
    await Promise.all([shutdownPromise, settlePromise]);
    expect(shutdownResolved).toBe(true);
    expect(run.getLedgerReadOpensDuringFinish()).toBeLessThanOrEqual(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("Q1: session_shutdown drains superseded settling Run 1 post-End gate and invalidates freshness", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const run1Settle = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    let shutdownResolved = false;
    const shutdownPromise = run.harness.ext
      .emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        run.harness.ctxHandle.ctx,
      )
      .then(() => {
        shutdownResolved = true;
      });
    await _waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await Promise.all([shutdownPromise, run1Settle]);
    expect(shutdownResolved).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger(0).ref)).toBe(false);
  });

  it("Q4: stray message_* and tool_call hooks are ignored or blocked while final settlement scan is pending", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      holdOperation: "settlement-scan",
    });
    const settlePromise = run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    await run.holdEntered.promise;

    const toolDecision = await run.harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "late-write-during-settle",
        toolName: "write",
        input: { path: "app.txt", content: "mutated\n" },
      },
      run.harness.ctxHandle.ctx,
    );
    expect(toolDecision).toMatchObject({ block: true });

    const repeatingUnit = `${"X".repeat(63)}Y`;
    const repeatingMessage = {
      role: "assistant",
      content: [{ type: "text", text: repeatingUnit.repeat(3) }],
      stopReason: "stop",
    };
    await run.harness.ext.emit(
      "message_start",
      { type: "message_start", message: repeatingMessage },
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "message_update",
      { type: "message_update", message: repeatingMessage },
      run.harness.ctxHandle.ctx,
    );
    expect(
      await run.harness.ext.emit(
        "message_end",
        { type: "message_end", message: repeatingMessage },
        run.harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await settlePromise;
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
  });

  it("reports omitted checks with Output.warning and preserves ordinary exit", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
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
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportWarning).toHaveBeenCalledTimes(1);
    expect(harness.reportError).not.toHaveBeenCalled();
    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.onOneShotFailure).not.toHaveBeenCalled();
  });

  it("reports invalid checks with safe fix example, no input echo, and one-shot failure", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        readChecks: async () => {
          return {
            selection: parseChecks("SECRET_RAW_INVALID_PAYLOAD"),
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
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    const diagnostic = harness.reportError.mock.calls[0]?.[0];
    expect(diagnostic?.fix).toContain(MAGPIE_CHECKS_FIX_EXAMPLE);
    expect(diagnostic?.message).not.toContain("SECRET_RAW_INVALID_PAYLOAD");
    expect(diagnostic?.fix).not.toContain("SECRET_RAW_INVALID_PAYLOAD");
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("M3 first refusal disposes hooks, closes ledger once, leaves evidence unusable, and suppresses competing diagnostics", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      baselineExits: [0],
      advanceTo: "agent_start",
    });
    run.harness.session.fail({
      available: false,
      code: "input-unverified",
      message: "Runtime blocked unverified input",
      fix: "Check ollama ps",
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportWarning).not.toHaveBeenCalled();
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    await expect(readEvidence(run.getLedger().ref)).rejects.toThrow();
  });

  it("one-shot terminal length stop suppresses competing check report while persisting unverified End", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      baselineExits: [0],
      advanceTo: "agent_start",
    });
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "length",
    });
    await run.harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      run.harness.ctxHandle.ctx,
    );
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).not.toHaveBeenCalled();
    expect(run.harness.reportWarning).not.toHaveBeenCalled();
    expect((await readEvidence(run.getLedger().ref)).verdict).toBe(
      "unverified",
    );
  });

  it("RPC terminal length stop reports unverified and notifies UI without setting one-shot failure", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      baselineExits: [0],
      advanceTo: "agent_start",
    });
    await emitTurnWithTools({
      ext: run.harness.ext,
      ctx: run.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "length",
    });
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).not.toHaveBeenCalled();
  });

  it("escapes control, ANSI, and bidi characters in reportChecks paths and reasons without writing to stdout", async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => {
        return true;
      });
    try {
      const run = await setupDeclaredRunFixture({
        suite,
        mode: "tui",
        baselineExits: [0],
        bindOverrides: {
          openLedgerFn: async (runOptions) => {
            const opened = await openLedger(runOptions);
            return {
              ...opened,
              path: "/tmp/guards/run-\x1b[31m\n\u202eevil/ledger.jsonl",
            };
          },
        },
      });
      await run.harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        run.harness.ctxHandle.ctx,
      );
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(run.harness.reportSuccess).toHaveBeenCalledTimes(1);
      const successText = run.harness.reportSuccess.mock.calls[0]?.[0] ?? "";
      expect(successText).toContain("\\x1b[31m\\n\\u202eevil");
      expect(
        [...successText].some((character) => {
          const code = character.codePointAt(0) ?? 0;
          return (
            code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x202e
          );
        }),
      ).toBe(false);
      expect(run.harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
      expect(run.harness.ctxHandle.notify.mock.calls[0]?.[1]).toBe("info");
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
