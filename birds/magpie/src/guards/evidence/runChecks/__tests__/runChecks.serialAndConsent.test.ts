import { symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { readEvidence } from "../../ledger/ledgerHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  createDeferred,
  makeBashToolResult,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks serial execution and safety consent", () => {
  it("serial mixed exits block second check until first resolves and record [7, 0] in both phases", async () => {
    const harness = await createCheckRunHarness({
      initGit: true,
      checks: [
        { id: "lint", command: "pnpm lint" },
        { id: "types", command: "pnpm type-check" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    const firstGate = createDeferred<AgentToolResult<unknown>>();
    const seenCallIds: string[] = [];
    const execute = vi.fn(
      async (
        toolCallId: string,
        params: { command: string; timeout?: number },
      ): Promise<AgentToolResult<unknown>> => {
        seenCallIds.push(toolCallId);
        if (params.command === "pnpm lint" && seenCallIds.length === 1) {
          return firstGate.promise;
        }
        return params.command === "pnpm lint"
          ? makeBashToolResult({ exitCode: 7, text: "lint failed" })
          : makeBashToolResult({ exitCode: 0, text: "types ok" });
      },
    );
    const createBashToolSpy = vi.fn(() => {
      return { execute };
    });

    const baselinePromise = runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 300_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: createBashToolSpy,
    });

    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    expect(execute).toHaveBeenCalledTimes(1);

    firstGate.resolve(makeBashToolResult({ exitCode: 7, text: "lint red" }));
    const baselinePass = await baselinePromise;

    expect(baselinePass.complete).toBe(true);
    if (!baselinePass.complete) {
      throw new Error("Expected baseline pass to complete.");
    }
    expect(
      baselinePass.results.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([7, 0]);
    expect(new Set(seenCallIds).size).toBe(2);
    expect(createBashToolSpy).toHaveBeenCalledWith(harness.workspace.cwd);

    // Edit workspace between baseline and completion; different digests pass.
    await writeFile(join(harness.fixture.cwd, "status.txt"), "AFTER\n", "utf8");

    const completionPass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "completion",
      attempt: 1,
      ctx,
      remainingMs: () => {
        return 300_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: createBashToolSpy,
    });

    expect(completionPass.complete).toBe(true);
    if (!completionPass.complete) {
      throw new Error("Expected completion pass to complete.");
    }
    expect(
      completionPass.results.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([7, 0]);
    expect(completionPass.digest).not.toBe(baselinePass.digest);

    // Neither check pass consumed checkpoint progress credit.
    expect(await harness.checkpoint.observe()).toBe("changed");

    await harness.ledger.finish({
      verdict: "failed",
      reason: "Check lint exited with code 7.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: completionPass.digest,
      endedAt: "2026-12-21T12:01:00.000Z",
    });
    const evidence = await readEvidence(harness.ledger.ref);
    expect(
      evidence.baseline.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([7, 0]);
    expect(
      evidence.completions[0]?.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([7, 0]);
  });

  it("denies confirmable checks headlessly and requires fresh per-operation approvals interactively", async () => {
    const headlessHarness = await createCheckRunHarness({
      initGit: true,
      checks: [
        { id: "reset", command: "git reset --hard" },
        { id: "second", command: "test -s status.txt" },
      ],
    });
    const { ctx: headlessCtx } = createFakeSafetyContext({
      cwd: headlessHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const headlessExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const headlessBashFactory = vi.fn(() => {
      return { execute: headlessExecute };
    });

    const headlessPass = await runChecks({
      run: headlessHarness.run,
      ledger: headlessHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: headlessCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: headlessBashFactory,
    });

    expect(headlessPass.complete).toBe(false);
    if (headlessPass.complete) {
      throw new Error("Expected headless confirmation to be denied.");
    }
    expect(headlessPass.failureKind).toBe("denied");
    expect(headlessExecute).not.toHaveBeenCalled();
    const headlessRows = await readLedgerResults(headlessHarness.ledger.path);
    expect(headlessRows).toHaveLength(1);
    expect(headlessRows[0]?.failureKind).toBe("denied");
    expect(headlessRows[0]?.afterDigest).toBe("unknown");
    await headlessHarness.ledger.close();

    // Interactive mode prompts freshly for each confirmable check.
    const interactiveHarness = await createCheckRunHarness({
      initGit: true,
      checks: [
        { id: "reset", command: "git reset --hard" },
        { id: "clean", command: "git clean -fd" },
      ],
    });
    let confirmCalls = 0;
    const { ctx: interactiveCtx, confirm } = createFakeSafetyContext({
      cwd: interactiveHarness.workspace.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        confirmCalls += 1;
        return confirmCalls === 1;
      },
    });
    const interactiveExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const interactiveBashFactory = vi.fn(() => {
      return { execute: interactiveExecute };
    });

    const interactivePass = await runChecks({
      run: interactiveHarness.run,
      ledger: interactiveHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: interactiveCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: interactiveBashFactory,
    });

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(interactiveExecute).toHaveBeenCalledTimes(1);
    expect(interactivePass.complete).toBe(false);
    if (interactivePass.complete) {
      throw new Error("Expected second declined check to fail pass.");
    }
    expect(interactivePass.failureKind).toBe("denied");
    const interactiveRows = await readLedgerResults(
      interactiveHarness.ledger.path,
    );
    expect(interactiveRows).toHaveLength(2);
    expect(interactiveRows[0]?.exitCode).toBe(0);
    expect(interactiveRows[1]?.failureKind).toBe("denied");
    await interactiveHarness.ledger.close();
  });

  it("blocks target swap after approval and refuses missing revalidation", async () => {
    const swapHarness = await createCheckRunHarness({
      checks: [{ id: "touch-out", command: "rm ../outside-target.txt" }],
    });
    const outsideTarget = join(swapHarness.fixture.root, "outside-target.txt");
    const secretEnv = join(swapHarness.fixture.cwd, ".env");
    await writeFile(outsideTarget, "original\n", "utf8");
    await writeFile(secretEnv, "SECRET=1\n", "utf8");

    const { ctx, confirm } = createFakeSafetyContext({
      cwd: swapHarness.workspace.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        return true;
      },
    });

    const originalScan = swapHarness.checkpoint.tree.scan;
    const swappedRun = {
      ...swapHarness.run,
      checkpoint: {
        ...swapHarness.checkpoint,
        tree: {
          ...swapHarness.checkpoint.tree,
          scan: async (declarationDigest: string) => {
            const digest = await originalScan(declarationDigest);
            await unlink(outsideTarget);
            await symlink(secretEnv, outsideTarget);
            return digest;
          },
        },
      },
    };
    const execute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const bashFactory = vi.fn(() => {
      return { execute };
    });

    const swapPass = await runChecks({
      run: swappedRun,
      ledger: swapHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: bashFactory,
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(swapPass.complete).toBe(false);
    if (swapPass.complete) {
      throw new Error("Expected target swap to block execution.");
    }
    expect(swapPass.failureKind).toBe("denied");
    await swapHarness.ledger.close();

    // Missing revalidation callback from authorize is refused fail-closed.
    const noRevalHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: noRevalCtx } = createFakeSafetyContext({
      cwd: noRevalHarness.workspace.cwd,
      mode: "tui",
      hasUI: true,
    });
    const noRevalExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const noRevalPass = await runChecks({
      run: noRevalHarness.run,
      ledger: noRevalHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: noRevalCtx,
      authorize: async () => {
        return { block: false };
      },
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: noRevalExecute };
      },
    });
    expect(noRevalExecute).not.toHaveBeenCalled();
    expect(noRevalPass.complete).toBe(false);
    if (noRevalPass.complete) {
      throw new Error("Expected missing revalidation to fail closed.");
    }
    expect(noRevalPass.failureKind).toBe("denied");
    await noRevalHarness.ledger.close();
  });
});
