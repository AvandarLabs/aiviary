import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type { Pass } from "../../evidence/runChecks/runChecks.ts";
import {
  makeBeforeSettleEvent,
  recordSyntheticPass,
  setupDeclaredRunFixture,
  waitBriefTick,
} from "./bindGuardsEvidenceTestHelpers.ts";
import { createGuardSuiteTracker } from "./bindGuardsTestHelpers.ts";
import { emitTurnWithTools } from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence shutdown draining and timer cleanup", () => {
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
    const activeGuardTimers = new Map<unknown, ReturnType<typeof setTimeout>>();
    const trackedClock = {
      setTimeout: (callback: () => void, delayMs: number) => {
        const token = {};
        const handle = globalThis.setTimeout(() => {
          activeGuardTimers.delete(token);
          callback();
        }, delayMs);
        activeGuardTimers.set(token, handle);
        return token;
      },
      clearTimeout: (token: unknown) => {
        const handle = activeGuardTimers.get(token);
        if (handle !== undefined) {
          activeGuardTimers.delete(token);
          globalThis.clearTimeout(handle);
        }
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(closeFinished).toBe(false);

    closeRelease.resolve();
    await shutdownPromise;
    expect(closeFinished).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("drains an abort-responsive in-flight check before resolving session_shutdown", async () => {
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(checkDrained).toBe(false);

    checkFinishGate.resolve();
    await shutdownPromise;
    await pendingBoundary;
    expect(checkDrained).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
  });

  it("closes a late openLedger handle before resolving session_shutdown", async () => {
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);
    expect(lateLedgerClosed).toBe(false);

    openRelease.resolve();
    await shutdownPromise;
    await pendingStart;
    expect(lateLedgerClosed).toBe(true);
    expect(lateCloseSpy).toHaveBeenCalledTimes(1);
  });
});
