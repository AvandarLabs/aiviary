import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capture } from "../../checkpoint/capture.ts";
import { isFresh, readEvidence } from "../../evidence/ledger/ledgerHelpers.ts";
import { setupDeclaredRunFixture } from "./bindGuardsEvidenceTestHelpers.ts";
import { createGuardSuiteTracker } from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence post-End artifact tampering defense", () => {
  it("removing ledger, retained spill, or replacing manifest while post-End scan is pending defeats verified reporting and sets one-shot exit 1", async () => {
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

  it("records wall-clock startedAt captured at run creation before slow capture in ledger Run row", async () => {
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
});
