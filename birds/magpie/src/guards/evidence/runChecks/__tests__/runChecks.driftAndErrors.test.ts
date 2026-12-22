import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  makeBashToolResult,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks workspace drift and scan/storage failures", () => {
  it("invalidates pass when bytes change within a check or between checks", async () => {
    // 1. Drift within check 1.
    const withinHarness = await createCheckRunHarness({
      checks: [
        { id: "mutates", command: "pnpm lint" },
        { id: "second", command: "pnpm type-check" },
      ],
    });
    const { ctx: withinCtx } = createFakeSafetyContext({
      cwd: withinHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const withinExecute = vi.fn(async () => {
      await writeFile(
        join(withinHarness.fixture.cwd, "status.txt"),
        "MUTATED\n",
        "utf8",
      );
      return makeBashToolResult({ exitCode: 0, text: "ok" });
    });

    const withinPass = await runChecks({
      run: withinHarness.run,
      ledger: withinHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: withinCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: withinExecute };
      },
    });

    expect(withinPass.complete).toBe(false);
    if (withinPass.complete) {
      throw new Error("Expected in-check mutation to invalidate pass.");
    }
    expect(withinPass.failureKind).toBe("drift");
    expect(withinExecute).toHaveBeenCalledTimes(1);
    const withinRows = await readLedgerResults(withinHarness.ledger.path);
    expect(withinRows).toHaveLength(1);
    expect(withinRows[0]?.exitCode).toBe(0);
    expect(withinRows[0]?.beforeDigest).not.toBe(withinRows[0]?.afterDigest);
    await withinHarness.ledger.close();

    // 2. Drift between check 1 and check 2.
    const betweenHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm lint" },
        { id: "second", command: "pnpm type-check" },
      ],
    });
    const { ctx: betweenCtx } = createFakeSafetyContext({
      cwd: betweenHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const betweenExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0, text: "ok" });
    });
    let authorizeCount = 0;
    const betweenPass = await runChecks({
      run: betweenHarness.run,
      ledger: betweenHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: betweenCtx,
      authorize: async () => {
        authorizeCount += 1;
        if (authorizeCount === 2) {
          await writeFile(
            join(betweenHarness.fixture.cwd, "status.txt"),
            "CHANGED\n",
            "utf8",
          );
        }
        return {
          block: false,
          revalidate: async () => {
            return { ok: true };
          },
        };
      },
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: betweenExecute };
      },
    });

    expect(betweenPass.complete).toBe(false);
    if (betweenPass.complete) {
      throw new Error("Expected between-check drift to invalidate pass.");
    }
    expect(betweenPass.failureKind).toBe("drift");
    expect(betweenExecute).toHaveBeenCalledTimes(1);
    const betweenRows = await readLedgerResults(betweenHarness.ledger.path);
    expect(betweenRows).toHaveLength(2);
    expect(betweenRows[0]?.exitCode).toBe(0);
    expect(betweenRows[1]?.failureKind).toBe("scan-error");
    expect(betweenRows[1]?.beforeDigest).not.toBe(betweenRows[0]?.beforeDigest);
    await betweenHarness.ledger.close();
  });

  it("distinguishes scan failures and ledger storage loss without throwing", async () => {
    // 1. Scan failure before execution.
    const scanHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: scanHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const failingScanRun = {
      ...scanHarness.run,
      checkpoint: {
        ...scanHarness.checkpoint,
        tree: {
          ...scanHarness.checkpoint.tree,
          scan: async () => {
            throw new Error("git root vanished");
          },
        },
      },
    };

    const scanPass = await runChecks({
      run: failingScanRun,
      ledger: scanHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute };
      },
    });

    expect(scanPass.complete).toBe(false);
    if (scanPass.complete) {
      throw new Error("Expected scan failure to stop pass.");
    }
    expect(scanPass.failureKind).toBe("scan-error");
    expect(execute).not.toHaveBeenCalled();
    const scanRows = await readLedgerResults(scanHarness.ledger.path);
    expect(scanRows[0]?.failureKind).toBe("scan-error");
    expect(scanRows[0]?.beforeDigest).toBe("unknown");
    await scanHarness.ledger.close();

    // 2. Storage loss when ledger.append rejects.
    const storageHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: storageCtx } = createFakeSafetyContext({
      cwd: storageHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    await storageHarness.ledger.close();

    const storagePass = await runChecks({
      run: storageHarness.run,
      ledger: storageHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: storageCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return {
          execute: async () => {
            return makeBashToolResult({ exitCode: 0, text: "ok" });
          },
        };
      },
    });

    expect(storagePass.complete).toBe(false);
    if (storagePass.complete) {
      throw new Error("Expected storage failure to stop pass.");
    }
    expect(storagePass.failureKind).toBe("storage-error");
  });
});
