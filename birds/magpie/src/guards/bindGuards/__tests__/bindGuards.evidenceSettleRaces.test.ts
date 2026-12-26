import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { healthyReadiness } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  createSession,
  createSessionOwner,
} from "../../../runtime/session/session.ts";
import { isFresh, readEvidence } from "../../evidence/ledger/ledgerHelpers.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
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

describe("bindGuards evidence settlement races and invalidation", () => {
  it("expiring the wall deadline during held settlement scan defeats provisional pass with a single wall-budget stop", async () => {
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

  it("advancing clock past wall deadline during held ledger.finish enforces wall-budget stop precedence and invalidates isFresh", async () => {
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

  it("rejects verified publication and permanently invalidates isFresh when a working file changes during held ledger.finish", async () => {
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

  it("replacing activeRun during held post-End gate suppresses late reporting, invalidates superseded isFresh, and lets Run 2 verify", async () => {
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

  it("suppresses late error reporting when activeRun is replaced during held unverified ledger.finish", async () => {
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

  it("AgentSession.prototype.abort during held pre-End scan writes unverified End, defeats certification, and restores prototype on shutdown", async () => {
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
    await abortFakeAgentSession(run.harness.ctxHandle.ctx["sessionManager"]);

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

  it("fails pre-settlement validation without writing a verified End when manifest is tampered before agent_before_settle", async () => {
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
});
