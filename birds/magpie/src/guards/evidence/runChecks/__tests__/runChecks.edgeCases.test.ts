import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { retainSpill } from "../../../shell/retainSpill/retainSpill.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  makeBashToolResult,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks spill conflicts, status gaps, and signal forwarding", () => {
  it("rejects update-vs-final spill conflict, missing required spill, nonzero lost spill, missing exit code, post-scan error, and forwards pre-settlement signals", async () => {
    // 1. Update-vs-final spill path conflict blocks retention on exit 0.
    const conflictHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const spillOne = join(
      conflictHarness.workspace.tmpDir,
      "pi-bash-aaaa000011112222.log",
    );
    const spillTwo = join(
      conflictHarness.workspace.tmpDir,
      "pi-bash-bbbb000011112222.log",
    );
    await writeFile(spillOne, "one\n", "utf8");
    await writeFile(spillTwo, "two\n", "utf8");
    const { ctx } = createFakeSafetyContext({
      cwd: conflictHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const retainConflict = vi.fn(retainSpill);
    const conflictPass = await runChecks({
      run: conflictHarness.run,
      ledger: conflictHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainConflict,
      createBashTool: () => {
        return {
          execute: async (
            _id: string,
            _params: { command: string },
            _signal?: AbortSignal,
            onUpdate?: AgentToolUpdateCallback<unknown>,
          ) => {
            onUpdate?.({
              content: [{ type: "text", text: "partial" }],
              details: { fullOutputPath: spillOne },
            });
            return {
              content: [
                {
                  type: "text",
                  text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${spillTwo}]`,
                },
              ],
              details: {
                truncation: { truncated: true },
                fullOutputPath: spillTwo,
              },
              structuredContent: {
                output: "two\n",
                truncated: false,
                exit_code: 0,
                wall_time_seconds: 0.1,
              },
            };
          },
        };
      },
    });
    expect(conflictPass.complete).toBe(false);
    expect(retainConflict).not.toHaveBeenCalled();
    if (!conflictPass.complete) {
      expect(conflictPass.failureKind).toBe("spill-lost");
    }
    await conflictHarness.ledger.close();

    // 2. Missing required spill (truncated: true with no fullOutputPath).
    const missingReqHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx: missingReqCtx } = createFakeSafetyContext({
      cwd: missingReqHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const missingReqExecute = vi.fn(async () => {
      return {
        content: [{ type: "text", text: "trimmed" }],
        details: { truncation: { truncated: true } },
        structuredContent: {
          output: "trimmed",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      };
    });
    const missingReqPass = await runChecks({
      run: missingReqHarness.run,
      ledger: missingReqHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: missingReqCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: missingReqExecute };
      },
    });
    expect(missingReqPass.complete).toBe(false);
    expect(missingReqExecute).toHaveBeenCalledTimes(1);
    const missingReqRows = await readLedgerResults(
      missingReqHarness.ledger.path,
    );
    expect(missingReqRows[0]?.exitCode).toBe(0);
    expect(missingReqRows[0]?.spill).toEqual({ status: "lost" });
    await missingReqHarness.ledger.close();

    // 3. Nonzero exit 7 with lost spill preserves exitCode 7 and stops pass.
    const nonzeroLostHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx: nonzeroCtx } = createFakeSafetyContext({
      cwd: nonzeroLostHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const nonzeroExecute = vi.fn(async () => {
      return {
        content: [
          {
            type: "text",
            text: "boom\n\nCommand exited with code 7",
          },
        ],
        details: { truncation: { truncated: true } },
        structuredContent: {
          output: "boom",
          truncated: true,
          exit_code: 7,
          wall_time_seconds: 0.1,
        },
        isError: true,
      };
    });
    const nonzeroLostPass = await runChecks({
      run: nonzeroLostHarness.run,
      ledger: nonzeroLostHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: nonzeroCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: nonzeroExecute };
      },
    });
    expect(nonzeroLostPass.complete).toBe(false);
    expect(nonzeroExecute).toHaveBeenCalledTimes(1);
    const nonzeroRows = await readLedgerResults(nonzeroLostHarness.ledger.path);
    expect(nonzeroRows[0]?.exitCode).toBe(7);
    expect(nonzeroRows[0]?.spill).toEqual({ status: "lost" });
    await nonzeroLostHarness.ledger.close();

    // 4. Thrown "Command terminated without an exit code" -> invalid-status.
    const noExitHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: noExitCtx } = createFakeSafetyContext({
      cwd: noExitHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const noExitPass = await runChecks({
      run: noExitHarness.run,
      ledger: noExitHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: noExitCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return {
          execute: async () => {
            throw new Error(
              "partial\n\nCommand terminated without an exit code",
            );
          },
        };
      },
    });
    expect(noExitPass.complete).toBe(false);
    if (!noExitPass.complete) {
      expect(noExitPass.failureKind).toBe("invalid-status");
    }
    const noExitRows = await readLedgerResults(noExitHarness.ledger.path);
    expect(noExitRows[0]?.failureKind).toBe("invalid-status");
    expect(noExitRows[0]?.tail).toBe("partial");
    await noExitHarness.ledger.close();

    // 5. Post-execution scan error fails closed and skips check 2.
    const postScanHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx: postScanCtx } = createFakeSafetyContext({
      cwd: postScanHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    let scanCalls = 0;
    const originalScan = postScanHarness.checkpoint.tree.scan;
    const postScanRun = {
      ...postScanHarness.run,
      checkpoint: {
        ...postScanHarness.checkpoint,
        tree: {
          ...postScanHarness.checkpoint.tree,
          scan: async (declarationDigest: string) => {
            scanCalls += 1;
            if (scanCalls === 2) {
              throw new Error("scan failed after exec");
            }
            return originalScan(declarationDigest);
          },
        },
      },
    };
    const postScanExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0, text: "ok" });
    });
    const postScanPass = await runChecks({
      run: postScanRun,
      ledger: postScanHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: postScanCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: postScanExecute };
      },
    });
    expect(postScanPass.complete).toBe(false);
    expect(postScanExecute).toHaveBeenCalledTimes(1);
    if (!postScanPass.complete) {
      expect(postScanPass.failureKind).toBe("scan-error");
    }
    const postScanRows = await readLedgerResults(postScanHarness.ledger.path);
    expect(postScanRows[0]?.failureKind).toBe("scan-error");
    expect(postScanRows[0]?.afterDigest).toBe("unknown");
    await postScanHarness.ledger.close();

    // 6. Combined signal propagates into ctx.ui.confirm when ctx.signal absent.
    const signalHarness = await createCheckRunHarness({
      initGit: true,
      checks: [{ id: "reset", command: "git reset --hard" }],
    });
    const runAbort = new AbortController();
    let confirmSawSignal: AbortSignal | undefined;
    const { ctx: noSignalCtx } = createFakeSafetyContext({
      cwd: signalHarness.workspace.cwd,
      mode: "tui",
      hasUI: true,
      signal: undefined,
      confirm: async (_title, _message, dialogOptions) => {
        confirmSawSignal = dialogOptions?.signal;
        runAbort.abort();
        return false;
      },
    });
    const signalPass = await runChecks({
      run: signalHarness.run,
      ledger: signalHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: noSignalCtx,
      signal: runAbort.signal,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return {
          execute: async () => {
            return makeBashToolResult({ exitCode: 0 });
          },
        };
      },
    });
    expect(confirmSawSignal).toBe(runAbort.signal);
    expect(signalPass.complete).toBe(false);
    if (!signalPass.complete) {
      expect(signalPass.failureKind).toBe("aborted");
    }
    await signalHarness.ledger.close();
  });
});
