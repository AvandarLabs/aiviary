import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isFresh,
  openLedger,
  readEvidence,
} from "../../evidence/ledger/ledgerHelpers.ts";
import { observeAgentSessionAbort } from "../sessionAbortObserverHelpers.ts";
import {
  abortFakeAgentSession,
  makeBeforeSettleEvent,
  setupDeclaredRunFixture,
} from "./bindGuardsEvidenceTestHelpers.ts";
import { createGuardSuiteTracker } from "./bindGuardsTestHelpers.ts";
import { emitTurnWithTools } from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence session abort observer and follow-up turns", () => {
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

  it("defeats verified reporting and invalidates publication when ctx.cwd mutates while verifyPublishedArtifacts is held", async () => {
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

  it("defeats verified reporting when AgentSession.prototype.abort fires during held verifyPublishedArtifacts even with aborted:false", async () => {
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

    await abortFakeAgentSession(run.harness.ctxHandle.ctx["sessionManager"]);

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

  it("defeats verified reporting and invalidates isFresh when AgentSession.prototype.abort fires during held post-End settlement scan", async () => {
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

    await abortFakeAgentSession(run.harness.ctxHandle.ctx["sessionManager"]);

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

  it("does not invalidate a frozen verified run when matching session abort fires right after synchronous acceptance", async () => {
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
                  postAcceptAbortDone = abortFakeAgentSession(
                    run.harness.ctxHandle.ctx["sessionManager"],
                  );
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

  it("preserves later delegating wrappers on teardown and reuses the record on re-subscription in observeAgentSessionAbort", async () => {
    const originalAbort = AgentSession.prototype.abort;
    const observerSymbol = Symbol.for("avandar.magpie.sessionAbortObserver.v1");
    const sessionManager = { id: "foreign-wrapper-sm" };
    const triggerFakeAbort = (): Promise<void> => {
      return abortFakeAgentSession(sessionManager);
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

      await triggerFakeAbort();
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

      await triggerFakeAbort();
      expect(foreignCalls).toBe(2);
      expect(observerCCalls).toBe(1);

      unsubC();
      expect(AgentSession.prototype.abort).toBe(foreignWrapper);

      await triggerFakeAbort();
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
});
