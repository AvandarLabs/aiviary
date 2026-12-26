import { realpath } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAGPIE_CHECKS_FIX_EXAMPLE,
  parseChecks,
} from "../../evidence/declarations/declarationsHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
} from "../../evidence/ledger/ledgerHelpers.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import {
  makeBeforeSettleEvent,
  setupDeclaredRunFixture,
  waitBriefTick,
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

describe("bindGuards evidence shutdown races, precedence, and reporting", () => {
  it("drains held single-pass ledger.finish with at most one read open on session_shutdown", async () => {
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdFinishRelease.resolve();
    await Promise.all([shutdownPromise, settlePromise]);
    expect(shutdownResolved).toBe(true);
    expect(run.getLedgerReadOpensDuringFinish()).toBeLessThanOrEqual(1);
    expect(await isFresh(run.getLedger().ref)).toBe(false);
  });

  it("drains superseded settling Run 1 post-End gate and invalidates freshness on session_shutdown", async () => {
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await Promise.all([shutdownPromise, run1Settle]);
    expect(shutdownResolved).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
    expect(await isFresh(run.getLedger(0).ref)).toBe(false);
  });

  it("ignores or blocks stray message_* and tool_call hooks while final settlement scan is pending", async () => {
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

  it("runtime integrity first refusal disposes hooks, closes ledger once, leaves evidence unusable, and suppresses competing diagnostics", async () => {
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

  it("drains held final settlement scan before resolving session_shutdown", async () => {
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
    await waitBriefTick();
    expect(shutdownResolved).toBe(false);

    run.holdScanRelease.resolve(run.getLastCompletionDigest());
    await Promise.all([shutdownPromise, settlePromise]);
    expect(shutdownResolved).toBe(true);
    expect(run.closeSpy).toHaveBeenCalledTimes(1);
  });
});
