import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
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

describe("runChecks timeouts, abort, and liveness gates", () => {
  it("clamps timeout to 120s or remaining 0.25s and refuses exhausted wall time", async () => {
    const harness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "test -s status.txt" },
        { id: "second", command: "grep -qx BEFORE status.txt" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    const recordedTimeouts: Array<number | undefined> = [];
    let currentRemainingMs = 500_000;
    const execute = vi.fn(
      async (
        _toolCallId: string,
        params: { command: string; timeout?: number },
      ) => {
        recordedTimeouts.push(params.timeout);
        currentRemainingMs = 250;
        return makeBashToolResult({ exitCode: 0 });
      },
    );

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return currentRemainingMs;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute };
      },
    });

    expect(pass.complete).toBe(true);
    expect(recordedTimeouts).toEqual([120, 0.25]);
    await harness.ledger.close();

    // Exhausted budget during wait refuses execution with timeout failureKind.
    const exhaustedHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "test -s status.txt" }],
    });
    const { ctx: exhaustedCtx } = createFakeSafetyContext({
      cwd: exhaustedHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    let exhaustedRemaining = 1_000;
    const exhaustedExecute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const exhaustedPass = await runChecks({
      run: exhaustedHarness.run,
      ledger: exhaustedHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: exhaustedCtx,
      authorize: async () => {
        return {
          block: false,
          revalidate: async () => {
            exhaustedRemaining = 0;
            return { ok: true };
          },
        };
      },
      remainingMs: () => {
        return exhaustedRemaining;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return { execute: exhaustedExecute };
      },
    });
    expect(exhaustedExecute).not.toHaveBeenCalled();
    expect(exhaustedPass.complete).toBe(false);
    if (exhaustedPass.complete) {
      throw new Error("Expected exhausted wall time to block check.");
    }
    expect(exhaustedPass.failureKind).toBe("timeout");
    await exhaustedHarness.ledger.close();
  });

  it("aborts an executing check cleanly and never runs subsequent checks", async () => {
    const harness = await createCheckRunHarness({
      checks: [
        { id: "slow", command: "sleep 30" },
        { id: "never", command: "test -s status.txt" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const abortController = new AbortController();

    const execute = vi.fn(
      async (
        _toolCallId: string,
        _params: { command: string; timeout?: number },
        signal?: AbortSignal,
      ) => {
        return new Promise<AgentToolResult<unknown>>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("partial output\n\nCommand aborted"));
            },
            { once: true },
          );
        });
      },
    );

    const passPromise = runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      signal: abortController.signal,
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

    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    abortController.abort();

    const pass = await passPromise;
    expect(pass.complete).toBe(false);
    if (pass.complete) {
      throw new Error("Expected aborted pass to be incomplete.");
    }
    expect(pass.failureKind).toBe("aborted");
    expect(execute).toHaveBeenCalledTimes(1);

    const rows = await readLedgerResults(harness.ledger.path);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.failureKind).toBe("aborted");
    expect(rows[0]?.afterDigest).toBe("unknown");
    expect(rows[0]?.tail).toBe("partial output");
    await harness.ledger.close();
  });

  it("performs zero executions after lost ownership, unhealthy runtime, or guard stop", async () => {
    const harness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "test -s status.txt" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
    });
    const authorizeSpy = vi.fn(async () => {
      return {
        block: false as const,
        revalidate: async () => {
          return { ok: true as const };
        },
      };
    });

    const lostPass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      authorize: authorizeSpy,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return false;
      },
      createBashTool: () => {
        return { execute };
      },
    });
    expect(lostPass.complete).toBe(false);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    const unhealthyPass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      authorize: authorizeSpy,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      isHealthy: () => {
        return false;
      },
      createBashTool: () => {
        return { execute };
      },
    });
    expect(unhealthyPass.complete).toBe(false);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    const stoppedPass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      authorize: authorizeSpy,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      isStopped: () => {
        return true;
      },
      createBashTool: () => {
        return { execute };
      },
    });
    expect(stoppedPass.complete).toBe(false);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    await harness.ledger.close();
  });
});
