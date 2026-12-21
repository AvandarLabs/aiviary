import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentBeforeSettleEvent,
  ToolCallEvent,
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
  type Selection,
} from "../../evidence/declarations.ts";
import {
  openLedger,
  readEvidence,
  type EvidenceRun,
  type Ledger,
} from "../../evidence/ledger.ts";
import type { CheckResult } from "../../evidence/records.ts";
import type { Pass, PassOptions } from "../../evidence/runChecks.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { WALL_BUDGET_MS, type BindGuardsOptions } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  emitTurnWithTools,
} from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Parses a valid check declaration list for tests or throws immediately. */
function _mustDeclareChecks(
  checks: ReadonlyArray<{ id: string; command: string }>,
): Extract<Selection, { kind: "declared" }> {
  const selection = parseChecks(JSON.stringify(checks));
  if (selection.kind !== "declared") {
    throw new Error("Expected valid declared check selection in test fixture.");
  }
  return selection;
}

/** Builds a minimal `AgentBeforeSettleEvent` for boundary tests. */
function _makeBeforeSettleEvent(
  overrides: Readonly<{
    outcome?: AgentBeforeSettleEvent["outcome"];
    entries?: AgentBeforeSettleEvent["entries"];
    shouldContinue?: boolean;
    canContinue?: boolean;
    pendingMessages?: AgentBeforeSettleEvent["context"]["pendingMessages"];
  }> = {},
): AgentBeforeSettleEvent {
  return {
    type: "agent_before_settle",
    outcome: overrides.outcome ?? "completed",
    entries: overrides.entries ?? [],
    continue: overrides.shouldContinue ?? false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: overrides.pendingMessages ?? [],
      canContinue: overrides.canContinue ?? false,
    },
  };
}

/** Appends synthetic ordinary check results to the pass ledger. */
async function _recordSyntheticPass(
  options: Readonly<{
    passOptions: Readonly<PassOptions>;
    exitCodes: readonly number[];
    tailPrefix?: string;
  }>,
): Promise<Pass> {
  const { passOptions, exitCodes, tailPrefix = "check" } = options;
  const digest = await passOptions.run.checkpoint.tree.scan(
    passOptions.run.selection.declarationDigest,
  );
  const results: CheckResult[] = [];
  for (const [index, check] of passOptions.run.selection.checks.entries()) {
    const exitCode = exitCodes[index] ?? 0;
    const row: CheckResult = {
      phase: passOptions.phase,
      attempt: passOptions.attempt,
      id: check.id,
      recordedAt: (passOptions.wallClock?.() ?? new Date()).toISOString(),
      durationMs: 12,
      beforeDigest: digest,
      afterDigest: digest,
      exitCode,
      tail: exitCode === 0 ? "" : `${tailPrefix}-${check.id}-fail`,
      truncated: false,
      spill: { status: "none" },
    };
    await passOptions.ledger.append(row);
    results.push(row);
  }
  return {
    complete: true,
    phase: passOptions.phase,
    attempt: passOptions.attempt,
    digest,
    results,
  };
}

describe("bindGuards M5 baseline ownership and boundary gating", () => {
  it("one baseline before work awaits one shared capture across concurrent starts, tolerates nonzero baseline, shares checkpoint with mutations, and never recaptures across continuations", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const selection = _mustDeclareChecks([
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
      return _recordSyntheticPass({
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
        readEvidenceFn: readEvidence,
      } as Record<string, unknown>,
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
    const realCheckpoint = await capture(realWorkspace);
    captureDeferred.resolve(realCheckpoint);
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

    // Retry, compaction, steering, and follow-up agent_start never recapture or re-baseline.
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

  it("aborts before work without forcing capture on invalid declaration, rejected readChecks, or alien cwd", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const alienDir = join(fixture.outsideDir, "alien-cwd");
    await mkdir(alienDir, { recursive: true });
    const realLaunchCwd = await realpath(fixture.cwd);

    // 1. Explicit invalid declaration never forces capture and aborts.
    const invalidCaptureSpy = vi.fn(capture);
    const invalidHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: invalidCaptureSpy,
        readChecks: async () => {
          return { selection: parseChecks("[]"), launchCwd: realLaunchCwd };
        },
      } as Record<string, unknown>,
    });
    suite.trackSession(invalidHarness.session);
    await invalidHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      invalidHarness.ctxHandle.ctx,
    );
    await invalidHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      invalidHarness.ctxHandle.ctx,
    );
    expect(invalidCaptureSpy).not.toHaveBeenCalled();
    expect(invalidHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    // 2. Rejected readChecks retains invalid state and aborts without capture.
    const rejectedCaptureSpy = vi.fn(capture);
    const readChecksRejecting = vi.fn(async () => {
      throw new Error("flag read exploded");
    });
    const rejectedHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: rejectedCaptureSpy,
        readChecks: readChecksRejecting,
      } as Record<string, unknown>,
    });
    suite.trackSession(rejectedHarness.session);
    await rejectedHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      rejectedHarness.ctxHandle.ctx,
    );
    await rejectedHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      rejectedHarness.ctxHandle.ctx,
    );
    expect(readChecksRejecting).toHaveBeenCalledTimes(1);
    expect(rejectedCaptureSpy).not.toHaveBeenCalled();
    expect(rejectedHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    // 3. Alien cwd refuses declared checks and aborts before capture.
    const alienCaptureSpy = vi.fn(capture);
    const alienHarness = await createGuardTestHarness({
      mode: "print",
      cwd: alienDir,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: alienCaptureSpy,
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: realLaunchCwd,
          };
        },
      } as Record<string, unknown>,
    });
    suite.trackSession(alienHarness.session);
    await alienHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      alienHarness.ctxHandle.ctx,
    );
    await alienHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      alienHarness.ctxHandle.ctx,
    );
    expect(alienCaptureSpy).not.toHaveBeenCalled();
    expect(alienHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("never forces capture when checks are omitted and aborts before work on unavailable baseline", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const realLaunchCwd = await realpath(fixture.cwd);

    // Omitted checks never force capture and never abort.
    const omittedCaptureSpy = vi.fn(capture);
    const omittedHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: omittedCaptureSpy,
        readChecks: async () => {
          return {
            selection: parseChecks(undefined),
            launchCwd: realLaunchCwd,
          };
        },
      } as Record<string, unknown>,
    });
    suite.trackSession(omittedHarness.session);
    await omittedHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      omittedHarness.ctxHandle.ctx,
    );
    await omittedHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      omittedHarness.ctxHandle.ctx,
    );
    expect(omittedCaptureSpy).not.toHaveBeenCalled();
    expect(omittedHarness.ctxHandle.abort).not.toHaveBeenCalled();

    // Unavailable baseline (incomplete baseline pass) aborts before work.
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
    const unstableHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: incompleteBaselineSpy,
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: realLaunchCwd,
          };
        },
      } as Record<string, unknown>,
    });
    suite.trackSession(unstableHarness.session);
    await unstableHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      unstableHarness.ctxHandle.ctx,
    );
    await unstableHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      unstableHarness.ctxHandle.ctx,
    );
    expect(incompleteBaselineSpy).toHaveBeenCalledTimes(1);
    expect(unstableHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("wires agent_before_settle repair continuations, preserves counters across turns, and invalidates candidates on turn_start", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const realLaunchCwd = await realpath(fixture.cwd);
    let completionCalls = 0;
    const runChecksSpy = vi.fn(async (passOptions: Readonly<PassOptions>) => {
      if (passOptions.phase === "baseline") {
        return _recordSyntheticPass({ passOptions, exitCodes: [1] });
      }
      completionCalls += 1;
      return _recordSyntheticPass({
        passOptions,
        exitCodes: completionCalls < 3 ? [2] : [0],
      });
    });

    const harness = await createGuardTestHarness({
      mode: "rpc",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: runChecksSpy,
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: realLaunchCwd,
          };
        },
      } as Record<string, unknown>,
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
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

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    const firstBoundary = await harness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    expect(firstBoundary).toMatchObject({ continue: true });

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 1,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    const secondBoundary = await harness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    expect(secondBoundary).toMatchObject({ continue: true });

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 2,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    const thirdBoundary = await harness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    expect(thirdBoundary).toBeUndefined();
    expect(completionCalls).toBe(3);

    // Starting another turn invalidates the previous assistant stop and candidate.
    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 3, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    const invalidatedBoundary = await harness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
    expect(invalidatedBoundary).toBeUndefined();
    expect(completionCalls).toBe(3);
  });
});

/** Runs baseline + turn 0 + green completion boundary, holding final scan. */
async function _setupProvisionalGreenWithHeldScan(
  options: Readonly<{
    mode?: "print" | "rpc" | "json" | "tui";
    owner?: ReturnType<typeof createSessionOwner>;
    failSyncOnCount?: number;
  }> = {},
) {
  const fixture = await createSafetyTempFixture();
  suite.trackCleanup(fixture.cleanup);
  await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
  const launchCwd = await realpath(fixture.cwd);
  const selection = _mustDeclareChecks([{ id: "unit", command: "pnpm test" }]);

  let scanCount = 0;
  let lastCompletionDigest = "";
  const finalScanEntered = createDeferred<void>();
  const finalScanDeferred = createDeferred<string>();
  const closeSpy = vi.fn<() => Promise<void>>();
  const finishSpy = vi.fn<Ledger["finish"]>();
  const openedLedgers: Ledger[] = [];
  let syncCalls = 0;

  const openLedgerSpy = vi.fn(async (runOptions: Readonly<EvidenceRun>) => {
    const customIo =
      options.failSyncOnCount === undefined
        ? undefined
        : {
            open: (async (...openArgs: Parameters<typeof open>) => {
              const handle = await open(...openArgs);
              const originalSync = handle.sync.bind(handle);
              handle.sync = async () => {
                syncCalls += 1;
                if (syncCalls === options.failSyncOnCount) {
                  throw new Error("simulated end fsync failure");
                }
                return originalSync();
              };
              return handle;
            }) as typeof open,
            lstat,
          };
    const realLedger = await openLedger({
      ...runOptions,
      ...(customIo !== undefined ? { io: customIo } : {}),
    });
    const wrapped: Ledger = {
      path: realLedger.path,
      ref: realLedger.ref,
      append: realLedger.append,
      finish: async (end) => {
        finishSpy(end);
        return realLedger.finish(end);
      },
      close: async () => {
        closeSpy();
        return realLedger.close();
      },
    };
    openedLedgers.push(wrapped);
    return wrapped;
  });

  const captureWrapped = vi.fn(async (workspace) => {
    const realCheckpoint = await capture(workspace);
    const wrappedTree: Checkpoint["tree"] = Object.freeze({
      ...realCheckpoint.tree,
      scan: async (declarationDigest: string) => {
        scanCount += 1;
        const realDigest = await realCheckpoint.tree.scan(declarationDigest);
        if (scanCount === 3) {
          finalScanEntered.resolve();
          return finalScanDeferred.promise;
        }
        return realDigest;
      },
    });
    return {
      ...realCheckpoint,
      tree: wrappedTree,
    };
  });

  const runChecksSpy = vi.fn(async (passOptions: Readonly<PassOptions>) => {
    const pass = await _recordSyntheticPass({
      passOptions,
      exitCodes: passOptions.phase === "baseline" ? [1] : [0],
    });
    if (passOptions.phase === "completion" && pass.complete) {
      lastCompletionDigest = pass.digest;
    }
    return pass;
  });

  const harness = await createGuardTestHarness({
    mode: options.mode ?? "print",
    cwd: fixture.cwd,
    hasUI: options.mode === "rpc" || options.mode === "tui",
    owner: options.owner,
    bindOverrides: {
      packageDir: fixture.packageDir,
      createWorkspaceFn: createWorkspace,
      authorizeFn: authorize,
      captureFn: captureWrapped,
      openLedgerFn: openLedgerSpy,
      runChecksFn: runChecksSpy,
      readEvidenceFn: readEvidence,
      readChecks: async () => {
        return { selection, launchCwd };
      },
    } as Partial<BindGuardsOptions>,
  });
  suite.trackSession(harness.session);

  await harness.ext.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    harness.ctxHandle.ctx,
  );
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
  await emitTurnWithTools({
    ext: harness.ext,
    ctx: harness.ctxHandle.ctx,
    turnIndex: 0,
    toolResultCount: 0,
    messageStopReason: "stop",
  });
  await harness.ext.emit(
    "agent_before_settle",
    _makeBeforeSettleEvent(),
    harness.ctxHandle.ctx,
  );
  const ledger = openedLedgers[0];
  if (ledger === undefined) {
    throw new Error("Expected baseline to open one ledger.");
  }
  return {
    fixture,
    harness,
    ledger,
    provisionalDigest: lastCompletionDigest,
    finalScanEntered,
    finalScanDeferred,
    closeSpy,
    finishSpy,
    getScanCount: () => {
      return scanCount;
    },
  };
}

describe("bindGuards M5 settlement ownership, Review Focus #5, and reporting", () => {
  it("settlement owns the last scan: expiring the hour during held final scan defeats provisional pass with a single M4 stop", async () => {
    vi.useFakeTimers();
    const {
      harness,
      ledger,
      provisionalDigest,
      finalScanEntered,
      finalScanDeferred,
      closeSpy,
    } = await _setupProvisionalGreenWithHeldScan({ mode: "print" });

    const settlePromise = harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    await finalScanEntered.promise;

    vi.advanceTimersByTime(WALL_BUDGET_MS);
    finalScanDeferred.resolve(provisionalDigest);
    await settlePromise;

    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "checks unverified",
    );
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    const saved = await readEvidence(ledger.ref);
    expect(saved.verdict).toBe("unverified");
  });

  it("settlement owns the last scan: swapping session during held final scan suppresses reporting and leaves evidence closed and unusable", async () => {
    const owner = createSessionOwner();
    const {
      harness,
      ledger,
      provisionalDigest,
      finalScanEntered,
      finalScanDeferred,
      closeSpy,
    } = await _setupProvisionalGreenWithHeldScan({ mode: "rpc", owner });

    const settlePromise = harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );
    await finalScanEntered.promise;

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
    finalScanDeferred.resolve(provisionalDigest);
    await settlePromise;

    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).not.toHaveBeenCalled();
    expect(harness.reportWarning).not.toHaveBeenCalled();
    expect(harness.ctxHandle.notify).not.toHaveBeenCalled();
    expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
  });

  it("settlement owns the last scan: byte drift, End sync failure, and aborted:true each defeat provisional pass", async () => {
    // 1. Byte drift before final scan defeats provisional pass.
    const driftFixture = await createSafetyTempFixture();
    suite.trackCleanup(driftFixture.cleanup);
    await writeFile(join(driftFixture.cwd, "app.txt"), "before\n", "utf8");
    const driftLaunchCwd = await realpath(driftFixture.cwd);
    const driftLedgers: Ledger[] = [];
    const driftHarness = await createGuardTestHarness({
      mode: "print",
      cwd: driftFixture.cwd,
      bindOverrides: {
        packageDir: driftFixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          driftLedgers.push(opened);
          return opened;
        },
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({
            passOptions,
            exitCodes: passOptions.phase === "baseline" ? [1] : [0],
          });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: driftLaunchCwd,
          };
        },
      },
    });
    suite.trackSession(driftHarness.session);
    await driftHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      driftHarness.ctxHandle.ctx,
    );
    await driftHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      driftHarness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: driftHarness.ext,
      ctx: driftHarness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await driftHarness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      driftHarness.ctxHandle.ctx,
    );
    await writeFile(join(driftFixture.cwd, "app.txt"), "drifted\n", "utf8");
    await driftHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      driftHarness.ctxHandle.ctx,
    );
    expect(driftHarness.reportSuccess).not.toHaveBeenCalled();
    expect(driftHarness.reportError).toHaveBeenCalledTimes(1);
    expect(driftHarness.onOneShotFailure).toHaveBeenCalledTimes(1);
    const driftEvidence = await readEvidence(driftLedgers[0]!.ref);
    expect(driftEvidence.verdict).toBe("unverified");

    // 2. Failing End fsync defeats provisional pass without appending a second End.
    const syncCase = await _setupProvisionalGreenWithHeldScan({
      mode: "print",
      failSyncOnCount: 4,
    });
    syncCase.finalScanDeferred.resolve(syncCase.provisionalDigest);
    await syncCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      syncCase.harness.ctxHandle.ctx,
    );
    expect(syncCase.harness.reportSuccess).not.toHaveBeenCalled();
    expect(syncCase.harness.reportError).toHaveBeenCalledTimes(1);
    expect(syncCase.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(syncCase.finishSpy).toHaveBeenCalledTimes(1);
    expect(syncCase.closeSpy).toHaveBeenCalledTimes(1);

    // 3. Delivering aborted:true after provisional pass defeats certification.
    const abortCase = await _setupProvisionalGreenWithHeldScan({
      mode: "print",
    });
    await abortCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      abortCase.harness.ctxHandle.ctx,
    );
    expect(abortCase.harness.reportSuccess).not.toHaveBeenCalled();
    expect(abortCase.harness.reportError).toHaveBeenCalledTimes(1);
    expect(abortCase.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(abortCase.closeSpy).toHaveBeenCalledTimes(1);
    const abortedEvidence = await readEvidence(abortCase.ledger.ref);
    expect(abortedEvidence.verdict).toBe("unverified");
  });

  it("handles skipped boundary, duplicate settlement, shutdown during execution, and a fresh RPC run cleanly", async () => {
    // 1. Skipped boundary yields unverified, never success.
    const skippedFixture = await createSafetyTempFixture();
    suite.trackCleanup(skippedFixture.cleanup);
    const skippedLaunchCwd = await realpath(skippedFixture.cwd);
    const skippedCloseSpy = vi.fn<() => Promise<void>>();
    const skippedHarness = await createGuardTestHarness({
      mode: "print",
      cwd: skippedFixture.cwd,
      bindOverrides: {
        packageDir: skippedFixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          return {
            ...opened,
            close: async () => {
              skippedCloseSpy();
              return opened.close();
            },
          };
        },
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: skippedLaunchCwd,
          };
        },
      },
    });
    suite.trackSession(skippedHarness.session);
    await skippedHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      skippedHarness.ctxHandle.ctx,
    );
    await skippedHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      skippedHarness.ctxHandle.ctx,
    );
    await skippedHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      skippedHarness.ctxHandle.ctx,
    );
    expect(skippedHarness.reportSuccess).not.toHaveBeenCalled();
    expect(skippedHarness.reportError).toHaveBeenCalledTimes(1);
    expect(skippedHarness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(skippedCloseSpy).toHaveBeenCalledTimes(1);

    // 2. Duplicate settlement publishes once, closes once, and keeps fresh RPC prompt usable.
    const dupCase = await _setupProvisionalGreenWithHeldScan({ mode: "rpc" });
    const firstSettle = dupCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      dupCase.harness.ctxHandle.ctx,
    );
    const secondSettle = dupCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      dupCase.harness.ctxHandle.ctx,
    );
    await dupCase.finalScanEntered.promise;
    dupCase.finalScanDeferred.resolve(dupCase.provisionalDigest);
    await Promise.all([firstSettle, secondSettle]);
    await dupCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      dupCase.harness.ctxHandle.ctx,
    );

    expect(dupCase.harness.reportSuccess).toHaveBeenCalledTimes(1);
    expect(dupCase.harness.reportSuccess.mock.calls[0]?.[0]).toContain(
      dupCase.provisionalDigest,
    );
    expect(dupCase.harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(dupCase.harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(dupCase.finishSpy).toHaveBeenCalledTimes(1);
    expect(dupCase.closeSpy).toHaveBeenCalledTimes(1);
    const verifiedEvidence = await readEvidence(dupCase.ledger.ref);
    expect(verifiedEvidence.verdict).toBe("verified");

    // Fresh RPC run on the same session starts cleanly with a new ledger.
    await dupCase.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      dupCase.harness.ctxHandle.ctx,
    );
    await dupCase.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      dupCase.harness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: dupCase.harness.ext,
      ctx: dupCase.harness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await dupCase.harness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      dupCase.harness.ctxHandle.ctx,
    );
    await dupCase.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      dupCase.harness.ctxHandle.ctx,
    );
    expect(dupCase.harness.reportSuccess).toHaveBeenCalledTimes(2);
    expect(dupCase.closeSpy).toHaveBeenCalledTimes(2);

    // 3. Shutdown during execution cancels check signal immediately, closes once, leaks no timer.
    vi.useFakeTimers();
    const shutdownFixture = await createSafetyTempFixture();
    suite.trackCleanup(shutdownFixture.cleanup);
    const shutdownLaunchCwd = await realpath(shutdownFixture.cwd);
    const shutdownCloseSpy = vi.fn<() => Promise<void>>();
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
    let openedShutdownLedger: Ledger | undefined;
    let capturedCheckSignal: AbortSignal | undefined;
    const checkStarted = createDeferred<void>();
    const heldCheckDeferred = createDeferred<Pass>();
    const shutdownHarness = await createGuardTestHarness({
      mode: "rpc",
      cwd: shutdownFixture.cwd,
      hasUI: true,
      bindOverrides: {
        packageDir: shutdownFixture.packageDir,
        clock: trackedClock,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          openedShutdownLedger = opened;
          return {
            ...opened,
            close: async () => {
              shutdownCloseSpy();
              return opened.close();
            },
          };
        },
        runChecksFn: async (passOptions) => {
          if (passOptions.phase === "baseline") {
            return _recordSyntheticPass({ passOptions, exitCodes: [1] });
          }
          capturedCheckSignal = passOptions.signal;
          checkStarted.resolve();
          return heldCheckDeferred.promise;
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd: shutdownLaunchCwd,
          };
        },
      },
    });
    suite.trackSession(shutdownHarness.session);
    // Simulate missing ctx.signal at pre-settlement.
    shutdownHarness.ctxHandle.setSignal(undefined);
    await shutdownHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      shutdownHarness.ctxHandle.ctx,
    );
    await shutdownHarness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      shutdownHarness.ctxHandle.ctx,
    );
    expect(activeGuardTimers.size).toBe(1);
    await shutdownHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      shutdownHarness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: shutdownHarness.ext,
      ctx: shutdownHarness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });

    const pendingBoundary = shutdownHarness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      shutdownHarness.ctxHandle.ctx,
    );
    await checkStarted.promise;
    expect(capturedCheckSignal).toBeDefined();
    expect(capturedCheckSignal?.aborted).toBe(false);

    await shutdownHarness.ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      shutdownHarness.ctxHandle.ctx,
    );
    expect(capturedCheckSignal?.aborted).toBe(true);
    expect(activeGuardTimers.size).toBe(0);
    expect(shutdownCloseSpy).toHaveBeenCalledTimes(1);

    heldCheckDeferred.resolve({
      complete: false,
      phase: "completion",
      attempt: 1,
      failureKind: "aborted",
      reason: "Cancelled.",
      results: [],
    });
    await pendingBoundary;

    expect(shutdownHarness.reportSuccess).not.toHaveBeenCalled();
    expect(shutdownHarness.reportError).not.toHaveBeenCalled();
    expect(shutdownHarness.ctxHandle.notify).not.toHaveBeenCalled();
    await expect(readEvidence(openedShutdownLedger!.ref)).rejects.toThrow();
  });

  it("reports exhausted red as failed, omitted as warning, invalid with safe fix, and preserves M3 refusal and one-shot truncation precedence", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);

    // 1. Exhausted stable red -> Output.error + onOneShotFailure in json mode.
    const failedLedgers: Ledger[] = [];
    const failedHarness = await createGuardTestHarness({
      mode: "json",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          failedLedgers.push(opened);
          return opened;
        },
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({
            passOptions,
            exitCodes: [0, 3],
          });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "lint", command: "pnpm lint" },
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(failedHarness.session);
    await failedHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      failedHarness.ctxHandle.ctx,
    );
    await failedHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      failedHarness.ctxHandle.ctx,
    );
    for (let turn = 0; turn < 3; turn += 1) {
      await emitTurnWithTools({
        ext: failedHarness.ext,
        ctx: failedHarness.ctxHandle.ctx,
        turnIndex: turn,
        toolResultCount: 0,
        messageStopReason: "stop",
      });
      await failedHarness.ext.emit(
        "agent_before_settle",
        _makeBeforeSettleEvent(),
        failedHarness.ctxHandle.ctx,
      );
    }
    await failedHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      failedHarness.ctxHandle.ctx,
    );
    expect(failedHarness.reportSuccess).not.toHaveBeenCalled();
    expect(failedHarness.reportError).toHaveBeenCalledTimes(1);
    const failDiag = failedHarness.reportError.mock.calls[0]?.[0];
    expect(failDiag?.message).toContain("unit (exit 3)");
    expect(failDiag?.message).toContain("attempts=3");
    expect(failDiag?.message).toContain("ledger.jsonl");
    expect(failDiag?.fix).toContain("ledger.jsonl");
    expect(failedHarness.ctxHandle.notify).not.toHaveBeenCalled();
    expect(failedHarness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect((await readEvidence(failedLedgers[0]!.ref)).verdict).toBe("failed");

    // 2. Omitted checks -> Output.warning and preserves exit status.
    const omittedHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        readChecks: async () => {
          return { selection: parseChecks(undefined), launchCwd };
        },
      },
    });
    suite.trackSession(omittedHarness.session);
    await omittedHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      omittedHarness.ctxHandle.ctx,
    );
    await omittedHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      omittedHarness.ctxHandle.ctx,
    );
    await omittedHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      omittedHarness.ctxHandle.ctx,
    );
    expect(omittedHarness.reportWarning).toHaveBeenCalledTimes(1);
    expect(omittedHarness.reportError).not.toHaveBeenCalled();
    expect(omittedHarness.reportSuccess).not.toHaveBeenCalled();
    expect(omittedHarness.onOneShotFailure).not.toHaveBeenCalled();

    // 3. Invalid input -> Output.error with safe fix example, no echo, exit 1.
    const invalidHarness = await createGuardTestHarness({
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
    suite.trackSession(invalidHarness.session);
    await invalidHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      invalidHarness.ctxHandle.ctx,
    );
    await invalidHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      invalidHarness.ctxHandle.ctx,
    );
    await invalidHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      invalidHarness.ctxHandle.ctx,
    );
    expect(invalidHarness.reportError).toHaveBeenCalledTimes(1);
    const invalidDiag = invalidHarness.reportError.mock.calls[0]?.[0];
    expect(invalidDiag?.fix).toContain(MAGPIE_CHECKS_FIX_EXAMPLE);
    expect(invalidDiag?.message).not.toContain("SECRET_RAW_INVALID_PAYLOAD");
    expect(invalidDiag?.fix).not.toContain("SECRET_RAW_INVALID_PAYLOAD");
    expect(invalidHarness.onOneShotFailure).toHaveBeenCalledTimes(1);

    // 4. M3 first refusal disposes guard hooks, closes ledger once, leaves interrupted evidence unusable, and suppresses competing diagnostics.
    const m3Ledgers: Ledger[] = [];
    const m3CloseSpy = vi.fn<() => Promise<void>>();
    const m3Harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          m3Ledgers.push(opened);
          return {
            ...opened,
            close: async () => {
              m3CloseSpy();
              return opened.close();
            },
          };
        },
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(m3Harness.session);
    await m3Harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      m3Harness.ctxHandle.ctx,
    );
    await m3Harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      m3Harness.ctxHandle.ctx,
    );
    m3Harness.session.fail({
      available: false,
      code: "input-unverified",
      message: "Runtime blocked unverified input",
      fix: "Check ollama ps",
    });
    await m3Harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      m3Harness.ctxHandle.ctx,
    );
    expect(m3Harness.reportSuccess).not.toHaveBeenCalled();
    expect(m3Harness.reportWarning).not.toHaveBeenCalled();
    expect(m3Harness.reportError).not.toHaveBeenCalled();
    expect(m3Harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(m3CloseSpy).toHaveBeenCalledTimes(1);
    await expect(readEvidence(m3Ledgers[0]!.ref)).rejects.toThrow();

    // 5. One-shot terminal length stop suppresses competing check report while persisting unverified End; RPC reports unverified.
    const lengthLedgers: Ledger[] = [];
    const lengthHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        openLedgerFn: async (runOptions) => {
          const opened = await openLedger(runOptions);
          lengthLedgers.push(opened);
          return opened;
        },
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(lengthHarness.session);
    await lengthHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      lengthHarness.ctxHandle.ctx,
    );
    await lengthHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      lengthHarness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: lengthHarness.ext,
      ctx: lengthHarness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "length",
    });
    await lengthHarness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      lengthHarness.ctxHandle.ctx,
    );
    await lengthHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      lengthHarness.ctxHandle.ctx,
    );
    expect(lengthHarness.reportSuccess).not.toHaveBeenCalled();
    expect(lengthHarness.reportError).not.toHaveBeenCalled();
    expect(lengthHarness.reportWarning).not.toHaveBeenCalled();
    expect((await readEvidence(lengthLedgers[0]!.ref)).verdict).toBe(
      "unverified",
    );

    const rpcLengthHarness = await createGuardTestHarness({
      mode: "rpc",
      cwd: fixture.cwd,
      hasUI: true,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(rpcLengthHarness.session);
    await rpcLengthHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      rpcLengthHarness.ctxHandle.ctx,
    );
    await rpcLengthHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      rpcLengthHarness.ctxHandle.ctx,
    );
    await emitTurnWithTools({
      ext: rpcLengthHarness.ext,
      ctx: rpcLengthHarness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "length",
    });
    await rpcLengthHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      rpcLengthHarness.ctxHandle.ctx,
    );
    expect(rpcLengthHarness.reportSuccess).not.toHaveBeenCalled();
    expect(rpcLengthHarness.reportError).toHaveBeenCalledTimes(1);
    expect(rpcLengthHarness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(rpcLengthHarness.onOneShotFailure).not.toHaveBeenCalled();
  });

  it("preserves before_agent_start timer across agent_start, catches hook throws as unverified, and refuses mid-run cwd switch", async () => {
    vi.useFakeTimers();
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const alienDir = join(fixture.outsideDir, "mid-run-alien");
    await mkdir(alienDir, { recursive: true });
    let nowMs = 0;

    // 1. Preserves original before_agent_start timer when agent_start arrives later.
    const timerHarness = await createGuardTestHarness({
      mode: "rpc",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        now: () => {
          return nowMs;
        },
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: async (passOptions) => {
          return _recordSyntheticPass({ passOptions, exitCodes: [0] });
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(timerHarness.session);
    await timerHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      timerHarness.ctxHandle.ctx,
    );
    await timerHarness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      timerHarness.ctxHandle.ctx,
    );
    nowMs = 10_000;
    await timerHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      timerHarness.ctxHandle.ctx,
    );
    nowMs = WALL_BUDGET_MS;
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    expect(timerHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await timerHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      timerHarness.ctxHandle.ctx,
    );
    expect(timerHarness.reportSuccess).not.toHaveBeenCalled();
    expect(timerHarness.reportError).toHaveBeenCalledTimes(1);
    expect(timerHarness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );

    vi.useRealTimers();

    // 2. Unexpected throw in runChecks never escapes hook and settles unverified.
    const throwingHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: async () => {
          throw new Error("unexpected check runner crash");
        },
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(throwingHarness.session);
    await throwingHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      throwingHarness.ctxHandle.ctx,
    );
    await expect(
      throwingHarness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        throwingHarness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    expect(throwingHarness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await throwingHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      throwingHarness.ctxHandle.ctx,
    );
    expect(throwingHarness.reportSuccess).not.toHaveBeenCalled();
    expect(throwingHarness.reportError).toHaveBeenCalledTimes(1);
    expect(throwingHarness.onOneShotFailure).toHaveBeenCalledTimes(1);

    // 3. Mid-run cwd switch before completion refuses execution and settles unverified.
    const midRunRunSpy = vi.fn(async (passOptions: Readonly<PassOptions>) => {
      return _recordSyntheticPass({ passOptions, exitCodes: [0] });
    });
    const midRunHarness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        createWorkspaceFn: createWorkspace,
        captureFn: capture,
        runChecksFn: midRunRunSpy,
        readChecks: async () => {
          return {
            selection: _mustDeclareChecks([
              { id: "unit", command: "pnpm test" },
            ]),
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(midRunHarness.session);
    await midRunHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      midRunHarness.ctxHandle.ctx,
    );
    await midRunHarness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      midRunHarness.ctxHandle.ctx,
    );
    expect(midRunRunSpy).toHaveBeenCalledTimes(1);
    await emitTurnWithTools({
      ext: midRunHarness.ext,
      ctx: midRunHarness.ctxHandle.ctx,
      turnIndex: 0,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    midRunHarness.ctxHandle.ctx["cwd"] = alienDir;
    const midRunReply = await midRunHarness.ext.emit(
      "agent_before_settle",
      _makeBeforeSettleEvent(),
      midRunHarness.ctxHandle.ctx,
    );
    expect(midRunReply).toBeUndefined();
    expect(midRunRunSpy).toHaveBeenCalledTimes(1);
    await midRunHarness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      midRunHarness.ctxHandle.ctx,
    );
    expect(midRunHarness.reportSuccess).not.toHaveBeenCalled();
    expect(midRunHarness.reportError).toHaveBeenCalledTimes(1);
    expect(midRunHarness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("escapes control, ANSI, and bidi characters in reportChecks paths and reasons without writing to stdout", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => {
        return true;
      });
    try {
      const harness = await createGuardTestHarness({
        mode: "tui",
        cwd: fixture.cwd,
        hasUI: true,
        bindOverrides: {
          packageDir: fixture.packageDir,
          createWorkspaceFn: createWorkspace,
          captureFn: capture,
          openLedgerFn: async (runOptions) => {
            const opened = await openLedger(runOptions);
            return {
              ...opened,
              path: "/tmp/guards/run-\x1b[31m\n\u202eevil/ledger.jsonl",
            };
          },
          runChecksFn: async (passOptions) => {
            return _recordSyntheticPass({ passOptions, exitCodes: [0] });
          },
          readChecks: async () => {
            return {
              selection: _mustDeclareChecks([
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
        _makeBeforeSettleEvent(),
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        harness.ctxHandle.ctx,
      );

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(harness.reportSuccess).toHaveBeenCalledTimes(1);
      const successText = harness.reportSuccess.mock.calls[0]?.[0] ?? "";
      expect(successText).toContain("\\x1b[31m\\n\\u202eevil");
      expect(
        [...successText].some((character) => {
          const code = character.codePointAt(0) ?? 0;
          return (
            code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x202e
          );
        }),
      ).toBe(false);
      expect(harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
      expect(harness.ctxHandle.notify.mock.calls[0]?.[1]).toBe("info");
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
