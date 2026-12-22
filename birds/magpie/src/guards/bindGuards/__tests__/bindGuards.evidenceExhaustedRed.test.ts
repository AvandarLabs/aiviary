import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isFresh, readEvidence } from "../../evidence/ledger/ledgerHelpers.ts";
import { setupDeclaredRunFixture } from "./bindGuardsEvidenceTestHelpers.ts";
import { createGuardSuiteTracker } from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence exhausted red settlement and concurrent freshness", () => {
  it("publishes failed End with safe IDs, ledger path, and one-shot failure on stable exhausted red", async () => {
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

  it("concurrent isFresh stays false while owner post-End gate is pending, then flips true on acceptance and false on rejection", async () => {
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

  it("preserves exhausted-red check IDs and nonzero exits when cwd drifts during pre-End settlement scan", async () => {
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
