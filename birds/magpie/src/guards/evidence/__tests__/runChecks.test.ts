import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
} from "../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import { createFakeSafetyContext } from "../../safety/__tests__/safetyTestHelpers.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createShell } from "../../shell/createShell.ts";
import { retainSpill } from "../../shell/retainSpill/retainSpill.ts";
import { makeBashResultFromOptions } from "../../shell/__tests__/createShellTestHelpers.ts";
import { buildCheckTail } from "../checkOutput.ts";
import { parseChecks, type Check } from "../declarations.ts";
import { isFresh, openLedger, readEvidence } from "../ledger.ts";
import {
  MAX_CHECK_TAIL_BYTES,
  decodeLedgerLines,
  type DeclaredSelection,
  type ResultRecord,
} from "../records.ts";
import { runChecks, type CreateBashToolFunction } from "../runChecks.ts";

afterEach(cleanupCheckpointTestFixtures);

const _RUN_STARTED_AT = "2026-12-21T12:00:00.000Z";

/** Parses checks into a `DeclaredSelection` for tests. */
function _declareChecks(checks: readonly Check[]): DeclaredSelection {
  const parsed = parseChecks(JSON.stringify(checks));
  if (parsed.kind !== "declared") {
    throw new Error("Expected declared checks in runChecks test.");
  }
  return parsed;
}

/** Creates a deferred promise with explicit resolve/reject controls. */
function _createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (error: unknown) => void;
} {
  let resolvePromise: ((value: TValue) => void) | undefined;
  let rejectPromise: ((error: unknown) => void) | undefined;
  const promise = new Promise<TValue>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  if (resolvePromise === undefined || rejectPromise === undefined) {
    throw new Error("Deferred initialization failed.");
  }
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

/** Creates a valid resolved pi bash `AgentToolResult` for a given exit code. */
function _makeBashToolResult(
  options: Readonly<{
    exitCode: number;
    text?: string;
    output?: string;
    truncated?: boolean;
  }>,
): AgentToolResult<unknown> {
  const isError = options.exitCode !== 0;
  const rawOutput = options.output ?? options.text ?? "";
  const displayText =
    options.text !== undefined
      ? isError
        ? `${options.text}\n\nCommand exited with code ${options.exitCode}`
        : options.text
      : isError
        ? `(no output)\n\nCommand exited with code ${options.exitCode}`
        : "(no output)";
  return {
    content: [{ type: "text", text: displayText }],
    details: undefined,
    structuredContent: {
      output: rawOutput,
      truncated: options.truncated ?? false,
      exit_code: options.exitCode,
      wall_time_seconds: 0.1,
    },
    ...(isError ? { isError: true } : {}),
  };
}

/** Reads decoded Result records directly from `ledger.jsonl`. */
async function _readLedgerResults(ledgerPath: string): Promise<ResultRecord[]> {
  const rawBytes = await readFile(ledgerPath);
  const records = decodeLedgerLines(rawBytes);
  return records.filter((record): record is ResultRecord => {
    return record.type === "result";
  });
}

/** Creates a real temp workspace, capture, and open ledger for a test. */
async function _createCheckRunHarness(
  options: Readonly<{ checks: readonly Check[]; initGit?: boolean }>,
) {
  const fixture = await createCheckpointTempFixture();
  if (options.initGit === true) {
    await initCheckpointGitRepo(fixture.cwd);
  }
  await writeFile(join(fixture.cwd, "status.txt"), "BEFORE\n", "utf8");
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  const checkpoint = await capture(workspace);
  const selection = _declareChecks(options.checks);
  const run = {
    selection,
    workspace,
    checkpoint,
    startedAt: _RUN_STARTED_AT,
  };
  const ledger = await openLedger(run);
  return { fixture, workspace, checkpoint, selection, run, ledger };
}

describe("runChecks serial execution, consent, timeouts, cancellation, and drift", () => {
  it("serial mixed exits block second check until first resolves and record [7, 0] in both phases", async () => {
    const harness = await _createCheckRunHarness({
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

    const firstGate = _createDeferred<AgentToolResult<unknown>>();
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
          ? _makeBashToolResult({ exitCode: 7, text: "lint failed" })
          : _makeBashToolResult({ exitCode: 0, text: "types ok" });
      },
    );
    const createBashToolSpy = vi.fn((() => {
      return { execute };
    }) as unknown as CreateBashToolFunction);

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

    firstGate.resolve(_makeBashToolResult({ exitCode: 7, text: "lint red" }));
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

    // Edit workspace between baseline and completion: different digests allowed.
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

    // Neither check pass consumed M4 checkpoint progress credit.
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
    const headlessHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0 });
    });
    const headlessBashFactory = vi.fn((() => {
      return { execute: headlessExecute };
    }) as unknown as CreateBashToolFunction);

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
    const headlessRows = await _readLedgerResults(headlessHarness.ledger.path);
    expect(headlessRows).toHaveLength(1);
    expect(headlessRows[0]?.failureKind).toBe("denied");
    expect(headlessRows[0]?.afterDigest).toBe("unknown");
    await headlessHarness.ledger.close();

    // Interactive mode prompts freshly for each confirmable check.
    const interactiveHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0 });
    });
    const interactiveBashFactory = vi.fn((() => {
      return { execute: interactiveExecute };
    }) as unknown as CreateBashToolFunction);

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
    const interactiveRows = await _readLedgerResults(
      interactiveHarness.ledger.path,
    );
    expect(interactiveRows).toHaveLength(2);
    expect(interactiveRows[0]?.exitCode).toBe(0);
    expect(interactiveRows[1]?.failureKind).toBe("denied");
    await interactiveHarness.ledger.close();
  });

  it("blocks target swap after approval and refuses missing revalidation", async () => {
    const swapHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0 });
    });
    const bashFactory = vi.fn((() => {
      return { execute };
    }) as unknown as CreateBashToolFunction);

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
    const noRevalHarness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: noRevalCtx } = createFakeSafetyContext({
      cwd: noRevalHarness.workspace.cwd,
      mode: "tui",
      hasUI: true,
    });
    const noRevalExecute = vi.fn(async () => {
      return _makeBashToolResult({ exitCode: 0 });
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
      createBashTool: (() => {
        return { execute: noRevalExecute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(noRevalExecute).not.toHaveBeenCalled();
    expect(noRevalPass.complete).toBe(false);
    if (noRevalPass.complete) {
      throw new Error("Expected missing revalidation to fail closed.");
    }
    expect(noRevalPass.failureKind).toBe("denied");
    await noRevalHarness.ledger.close();
  });

  it("clamps timeout to 120s or remaining 0.25s and refuses exhausted wall time", async () => {
    const harness = await _createCheckRunHarness({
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
        return _makeBashToolResult({ exitCode: 0 });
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(pass.complete).toBe(true);
    expect(recordedTimeouts).toEqual([120, 0.25]);
    await harness.ledger.close();

    // Exhausted budget during wait refuses execution with timeout failureKind.
    const exhaustedHarness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "test -s status.txt" }],
    });
    const { ctx: exhaustedCtx } = createFakeSafetyContext({
      cwd: exhaustedHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    let exhaustedRemaining = 1_000;
    const exhaustedExecute = vi.fn(async () => {
      return _makeBashToolResult({ exitCode: 0 });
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
      createBashTool: (() => {
        return { execute: exhaustedExecute };
      }) as unknown as CreateBashToolFunction,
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
    const harness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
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

    const rows = await _readLedgerResults(harness.ledger.path);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.failureKind).toBe("aborted");
    expect(rows[0]?.afterDigest).toBe("unknown");
    expect(rows[0]?.tail).toBe("partial output");
    await harness.ledger.close();
  });

  it("invalidates pass when bytes change within a check or between checks", async () => {
    // 1. Drift within check 1.
    const withinHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0, text: "ok" });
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
      createBashTool: (() => {
        return { execute: withinExecute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(withinPass.complete).toBe(false);
    if (withinPass.complete) {
      throw new Error("Expected in-check mutation to invalidate pass.");
    }
    expect(withinPass.failureKind).toBe("drift");
    expect(withinExecute).toHaveBeenCalledTimes(1);
    const withinRows = await _readLedgerResults(withinHarness.ledger.path);
    expect(withinRows).toHaveLength(1);
    expect(withinRows[0]?.exitCode).toBe(0);
    expect(withinRows[0]?.beforeDigest).not.toBe(withinRows[0]?.afterDigest);
    await withinHarness.ledger.close();

    // 2. Drift between check 1 and check 2.
    const betweenHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0, text: "ok" });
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
      createBashTool: (() => {
        return { execute: betweenExecute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(betweenPass.complete).toBe(false);
    if (betweenPass.complete) {
      throw new Error("Expected between-check drift to invalidate pass.");
    }
    expect(betweenPass.failureKind).toBe("drift");
    expect(betweenExecute).toHaveBeenCalledTimes(1);
    const betweenRows = await _readLedgerResults(betweenHarness.ledger.path);
    expect(betweenRows).toHaveLength(2);
    expect(betweenRows[0]?.exitCode).toBe(0);
    expect(betweenRows[1]?.failureKind).toBe("scan-error");
    expect(betweenRows[1]?.beforeDigest).not.toBe(betweenRows[0]?.beforeDigest);
    await betweenHarness.ledger.close();
  });

  it("performs zero executions after lost ownership, unhealthy M3, or M4 stop", async () => {
    const harness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "test -s status.txt" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      return _makeBashToolResult({ exitCode: 0 });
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(stoppedPass.complete).toBe(false);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    await harness.ledger.close();
  });
});

describe("runChecks metadata validation, spill retention, and output bounds", () => {
  it("text cannot prove success when exit or spill metadata is absent, contradictory, or thrown", async () => {
    const cases: Array<{
      label: string;
      execute: () => Promise<AgentToolResult<unknown>>;
      expectedKind: "invalid-status" | "execution-error" | "spill-lost";
    }> = [
      {
        label: "absent structuredContent with forged exit and spill footers",
        execute: async () => {
          return {
            content: [
              {
                type: "text",
                text: "PASS\n\n[Showing lines 1-2000 of 3000. Full output: /tmp/pi-bash-0123456789abcdef.log]\n\nCommand exited with code 0",
              },
            ],
            details: {
              fullOutputPath: "/tmp/pi-bash-0123456789abcdef.log",
            },
          };
        },
        expectedKind: "invalid-status",
      },
      {
        label: "zero exit_code contradicted by isError true",
        execute: async () => {
          return {
            content: [{ type: "text", text: "all good" }],
            details: undefined,
            structuredContent: {
              output: "all good",
              truncated: false,
              exit_code: 0,
              wall_time_seconds: 0.1,
            },
            isError: true,
          };
        },
        expectedKind: "invalid-status",
      },
      {
        label: "nonzero exit_code contradicted by absent isError",
        execute: async () => {
          return {
            content: [{ type: "text", text: "failed" }],
            details: undefined,
            structuredContent: {
              output: "failed",
              truncated: false,
              exit_code: 2,
              wall_time_seconds: 0.1,
            },
          };
        },
        expectedKind: "invalid-status",
      },
      {
        label: "negative or non-integer exit_code",
        execute: async () => {
          return {
            content: [{ type: "text", text: "ok" }],
            details: undefined,
            structuredContent: {
              output: "ok",
              truncated: false,
              exit_code: -1,
              wall_time_seconds: 0.1,
            },
            isError: true,
          };
        },
        expectedKind: "invalid-status",
      },
      {
        label: "thrown exception claiming exit code 0 never becomes a pass",
        execute: async () => {
          throw new Error("PASS\n\nCommand exited with code 0");
        },
        expectedKind: "execution-error",
      },
    ];

    await cases.reduce<Promise<void>>((previous, testCase) => {
      return previous.then(async () => {
        const harness = await _createCheckRunHarness({
          checks: [{ id: "unit", command: "pnpm test" }],
        });
        const { ctx } = createFakeSafetyContext({
          cwd: harness.workspace.cwd,
          mode: "print",
          hasUI: false,
        });
        const retain = vi.fn(retainSpill);

        const pass = await runChecks({
          run: harness.run,
          ledger: harness.ledger,
          phase: "baseline",
          attempt: 0,
          ctx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
          retainSpill: retain,
          createBashTool: (() => {
            return { execute: testCase.execute };
          }) as unknown as CreateBashToolFunction,
        });

        expect(pass.complete, testCase.label).toBe(false);
        if (pass.complete) {
          throw new Error(`Expected incomplete pass for ${testCase.label}`);
        }
        expect(pass.failureKind, testCase.label).toBe(testCase.expectedKind);
        expect(retain, testCase.label).not.toHaveBeenCalled();
        await harness.ledger.close();
      });
    }, Promise.resolve());

    // Contradictory details vs structuredContent spill paths never call retain.
    const conflictHarness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const spillA = join(
      conflictHarness.workspace.tmpDir,
      "pi-bash-0011223344556677.log",
    );
    const spillB = join(
      conflictHarness.workspace.tmpDir,
      "pi-bash-8899aabbccddeeff.log",
    );
    await writeFile(spillA, "bytes-a\n", "utf8");
    await writeFile(spillB, "bytes-b\n", "utf8");
    const { ctx: conflictCtx } = createFakeSafetyContext({
      cwd: conflictHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const conflictRetain = vi.fn(retainSpill);

    const conflictPass = await runChecks({
      run: conflictHarness.run,
      ledger: conflictHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: conflictCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: conflictRetain,
      createBashTool: (() => {
        return {
          execute: async () => {
            return {
              content: [
                {
                  type: "text",
                  text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${spillA}]`,
                },
              ],
              details: { fullOutputPath: spillA },
              structuredContent: {
                output: "bounded",
                truncated: true,
                full_output_path: spillB,
                exit_code: 0,
                wall_time_seconds: 0.1,
              },
            };
          },
        };
      }) as unknown as CreateBashToolFunction,
    });

    expect(conflictPass.complete).toBe(false);
    expect(conflictRetain).not.toHaveBeenCalled();
    const conflictRows = await _readLedgerResults(conflictHarness.ledger.path);
    expect(conflictRows[0]?.exitCode).toBe(0);
    expect(conflictRows[0]?.spill).toEqual({ status: "lost" });
    await conflictHarness.ledger.close();
  });

  it("keeps a zero exit with a lost or missing spill unverified and stops the pass", async () => {
    // 1. Retention failure on exit 0.
    const lostHarness = await _createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: lostHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const missingSpill = join(
      lostHarness.workspace.tmpDir,
      "pi-bash-deadbeef01234567.log",
    );
    const execute = vi.fn(async () => {
      return {
        content: [
          {
            type: "text",
            text: `all green\n\n[Showing lines 1-2000 of 3000. Full output: ${missingSpill}]`,
          },
        ],
        details: {
          truncation: {
            truncated: true,
            truncatedBy: "lines",
            content: "all green",
            totalLines: 3000,
            outputLines: 2000,
            totalBytes: 60_000,
            outputBytes: 40_000,
            lastLinePartial: false,
            firstLineExceedsLimit: false,
            maxLines: 2000,
            maxBytes: 51_200,
          },
          fullOutputPath: missingSpill,
        },
        structuredContent: {
          output: "all green",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.2,
        },
      };
    });

    const lostPass = await runChecks({
      run: lostHarness.run,
      ledger: lostHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(lostPass.complete).toBe(false);
    if (lostPass.complete) {
      throw new Error("Zero exit with lost spill must remain incomplete.");
    }
    expect(lostPass.failureKind).toBe("spill-lost");
    expect(execute).toHaveBeenCalledTimes(1);
    const lostRows = await _readLedgerResults(lostHarness.ledger.path);
    expect(lostRows).toHaveLength(1);
    expect(lostRows[0]?.exitCode).toBe(0);
    expect(lostRows[0]?.truncated).toBe(true);
    expect(lostRows[0]?.spill).toEqual({ status: "lost" });
    expect(lostRows[0]?.tail).toBe("all green");
    expect(lostRows[0]?.tail).not.toContain(missingSpill);
    await lostHarness.ledger.finish({
      verdict: "unverified",
      reason: lostPass.reason,
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: "2026-12-21T12:02:00.000Z",
    });
    expect(await isFresh(lostHarness.ledger.ref)).toBe(false);

    // 2. Original spill error (ENOSPC) and missing required spill on exit 0.
    const origErrorHarness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: origCtx } = createFakeSafetyContext({
      cwd: origErrorHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const retainOrig = vi.fn(retainSpill);
    const rawSystemError =
      "ENOSPC: no space left on device, write '/private/secret/tmp/pi-bash-0123456789abcdef.log'";
    const origPass = await runChecks({
      run: origErrorHarness.run,
      ledger: origErrorHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: origCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainOrig,
      createBashTool: (() => {
        return {
          execute: async () => {
            return {
              content: [
                {
                  type: "text",
                  text: `ok output\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]`,
                },
              ],
              details: {
                truncation: { truncated: true },
                fullOutputError: rawSystemError,
              },
              structuredContent: {
                output: "ok output",
                truncated: false,
                exit_code: 0,
                wall_time_seconds: 0.1,
              },
            };
          },
        };
      }) as unknown as CreateBashToolFunction,
    });
    expect(origPass.complete).toBe(false);
    expect(retainOrig).not.toHaveBeenCalled();
    const origRows = await _readLedgerResults(origErrorHarness.ledger.path);
    expect(origRows[0]?.exitCode).toBe(0);
    expect(origRows[0]?.spill).toEqual({ status: "lost" });
    expect(origRows[0]?.tail).toBe("ok output");
    expect(origRows[0]?.tail).not.toContain("ENOSPC");
    expect(origRows[0]?.tail).not.toContain("/private/secret");
    await origErrorHarness.ledger.close();

    // 3. Retained spill deleted during check 2 fails before pass publication.
    const deletedHarness = await _createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx: deletedCtx } = createFakeSafetyContext({
      cwd: deletedHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const spillFile = join(
      deletedHarness.workspace.tmpDir,
      "pi-bash-1122334455667788.log",
    );
    await writeFile(spillFile, "full bytes\n", "utf8");
    let firstRetainedPath: string | undefined;
    const trackingRetain = vi.fn(async (options) => {
      const retained = await retainSpill(options);
      firstRetainedPath = retained.path;
      return retained;
    });
    let callCount = 0;
    const deletedPass = await runChecks({
      run: deletedHarness.run,
      ledger: deletedHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: deletedCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: trackingRetain,
      createBashTool: (() => {
        return {
          execute: async () => {
            callCount += 1;
            if (callCount === 1) {
              return {
                content: [
                  {
                    type: "text",
                    text: `tail1\n\n[Showing lines 1-2000 of 3000. Full output: ${spillFile}]`,
                  },
                ],
                details: {
                  truncation: { truncated: true },
                  fullOutputPath: spillFile,
                },
                structuredContent: {
                  output: "full bytes\n",
                  truncated: false,
                  exit_code: 0,
                  wall_time_seconds: 0.1,
                },
              };
            }
            if (firstRetainedPath !== undefined) {
              await unlink(firstRetainedPath);
            }
            return _makeBashToolResult({ exitCode: 0, text: "tail2" });
          },
        };
      }) as unknown as CreateBashToolFunction,
    });
    expect(deletedPass.complete).toBe(false);
    if (deletedPass.complete) {
      throw new Error("Lost spill before publication must fail pass.");
    }
    expect(deletedPass.failureKind).toBe("spill-lost");
    await deletedHarness.ledger.close();

    // 4. Same-length edit, different-length truncation, and same-path inode
    // replacement on a retained spill during check 2 all fail closed as
    // spill-lost so a zero exit cannot certify.
    const tamperModes: Array<{
      label: string;
      tamper: (spillPath: string) => Promise<void>;
    }> = [
      {
        label: "same-length in-place edit",
        tamper: async (spillPath) => {
          const handle = await open(spillPath, "r+");
          try {
            const forged = Buffer.from("FAKE bytes\n", "utf8");
            await handle.write(forged, 0, forged.byteLength, 0);
          } finally {
            await handle.close();
          }
        },
      },
      {
        label: "different-length truncation",
        tamper: async (spillPath) => {
          const handle = await open(spillPath, "r+");
          try {
            await handle.truncate(4);
          } finally {
            await handle.close();
          }
        },
      },
      {
        label: "same-path replacement with identical bytes",
        tamper: async (spillPath) => {
          const copyPath = `${spillPath}.replacement`;
          await copyFile(spillPath, copyPath);
          await chmod(copyPath, 0o600);
          await rename(copyPath, spillPath);
        },
      },
    ];

    await tamperModes.reduce<Promise<void>>((previous, mode) => {
      return previous.then(async () => {
        const tamperHarness = await _createCheckRunHarness({
          checks: [
            { id: "first", command: "pnpm test" },
            { id: "second", command: "pnpm lint" },
          ],
        });
        const { ctx: tamperCtx } = createFakeSafetyContext({
          cwd: tamperHarness.workspace.cwd,
          mode: "print",
          hasUI: false,
        });
        const sourceSpill = join(
          tamperHarness.workspace.tmpDir,
          "pi-bash-2233445566778899.log",
        );
        await writeFile(sourceSpill, "full bytes\n", "utf8");
        let capturedSpillPath: string | undefined;
        const tamperRetain = vi.fn(async (retainOptions) => {
          const retained = await retainSpill(retainOptions);
          capturedSpillPath = retained.path;
          return retained;
        });
        let execCalls = 0;
        const tamperPass = await runChecks({
          run: tamperHarness.run,
          ledger: tamperHarness.ledger,
          phase: "baseline",
          attempt: 0,
          ctx: tamperCtx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
          retainSpill: tamperRetain,
          createBashTool: (() => {
            return {
              execute: async () => {
                execCalls += 1;
                if (execCalls === 1) {
                  return {
                    content: [
                      {
                        type: "text",
                        text: `tail1\n\n[Showing lines 1-2000 of 3000. Full output: ${sourceSpill}]`,
                      },
                    ],
                    details: {
                      truncation: { truncated: true },
                      fullOutputPath: sourceSpill,
                    },
                    structuredContent: {
                      output: "full bytes\n",
                      truncated: false,
                      exit_code: 0,
                      wall_time_seconds: 0.1,
                    },
                  };
                }
                if (capturedSpillPath !== undefined) {
                  await mode.tamper(capturedSpillPath);
                }
                return _makeBashToolResult({ exitCode: 0, text: "tail2" });
              },
            };
          }) as unknown as CreateBashToolFunction,
        });
        expect(tamperPass.complete, mode.label).toBe(false);
        if (tamperPass.complete) {
          throw new Error(`Expected ${mode.label} to fail pass closed.`);
        }
        expect(tamperPass.failureKind, mode.label).toBe("spill-lost");
        await tamperHarness.ledger.close();
      });
    }, Promise.resolve());
  });

  it("retains same-call spill on thrown timeout and strips footer and status", async () => {
    const harness = await _createCheckRunHarness({
      checks: [{ id: "slow", command: "pnpm test" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const sourceSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-abcdef0123456789.log",
    );
    const fullSpillBytes = "full timeout spill output\nline 2\n";
    await writeFile(sourceSpill, fullSpillBytes, "utf8");
    const retainSpy = vi.fn(retainSpill);

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainSpy,
      createBashTool: (() => {
        return {
          execute: async (
            _id: string,
            _params: { command: string; timeout?: number },
            _signal?: AbortSignal,
            onUpdate?: AgentToolUpdateCallback<unknown>,
          ) => {
            onUpdate?.({
              content: [{ type: "text", text: "partial tail" }],
              details: {
                truncation: { truncated: true },
                fullOutputPath: sourceSpill,
              },
            });
            throw new Error(
              `partial tail\n\n[Showing lines 1-2000 of 3000. Full output: ${sourceSpill}]\n\nCommand timed out after 5 seconds`,
            );
          },
        };
      }) as unknown as CreateBashToolFunction,
    });

    expect(pass.complete).toBe(false);
    if (pass.complete) {
      throw new Error("Expected thrown timeout to be incomplete.");
    }
    expect(pass.failureKind).toBe("timeout");
    expect(retainSpy).toHaveBeenCalledTimes(1);

    const rows = await _readLedgerResults(harness.ledger.path);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.failureKind).toBe("timeout");
    expect(row?.afterDigest).toBe("unknown");
    expect(row?.truncated).toBe(true);
    expect(row?.tail).toBe("partial tail");
    expect(row?.tail).not.toContain(sourceSpill);
    expect(row?.spill.status).toBe("retained");
    if (row?.spill.status === "retained") {
      const retainedAbsolute = join(
        harness.checkpoint.directory,
        row.spill.path,
      );
      const retainedBytes = await readFile(retainedAbsolute, "utf8");
      expect(retainedBytes).toBe(fullSpillBytes);
      const stats = await lstat(retainedAbsolute);
      expect(stats.mode & 0o777).toBe(0o600);
    }

    await harness.ledger.finish({
      verdict: "unverified",
      reason: pass.reason,
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: "2026-12-21T12:03:00.000Z",
    });
    const evidence = await readEvidence(harness.ledger.ref);
    expect(evidence.verdict).toBe("unverified");
  });

  it("retains full bytes on successful truncation without disturbing model run.shell.lastFailure", async () => {
    const harness = await _createCheckRunHarness({
      checks: [
        { id: "big-pass", command: "pnpm test" },
        { id: "big-fail", command: "pnpm lint" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    // Separate model shell tracker already recorded exit 42.
    const modelShell = createShell();
    await modelShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "model-call-1",
        text: "model failed\n\nCommand exited with code 42",
        isError: true,
        structuredContent: {
          output: "model failed",
          truncated: false,
          exit_code: 42,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: harness.workspace,
      directory: harness.checkpoint.directory,
    });
    expect(modelShell.lastFailure()).toEqual({ kind: "exit", exitCode: 42 });

    const passSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-1234567890abcdef.log",
    );
    const failSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-fedcba0987654321.log",
    );
    const passFullContent = `pass-header\n${"p".repeat(60_000)}\npass-tail\n`;
    const failFullContent = `fail-header\n${"f".repeat(60_000)}\nfail-tail\n`;
    await writeFile(passSpill, passFullContent, "utf8");
    await writeFile(failSpill, failFullContent, "utf8");

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return {
          execute: async (_id: string, params: { command: string }) => {
            if (params.command === "pnpm test") {
              return {
                content: [
                  {
                    type: "text",
                    text: `pass-tail\n\n[Showing lines 1-2000 of 3000 (50.0KB limit). Full output: ${passSpill}]`,
                  },
                ],
                details: {
                  truncation: { truncated: true },
                  fullOutputPath: passSpill,
                },
                structuredContent: {
                  output: passFullContent,
                  truncated: false,
                  exit_code: 0,
                  wall_time_seconds: 0.3,
                },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: `fail-tail\n\n[Showing lines 1-2000 of 3000. Full output: ${failSpill}]\n\nCommand exited with code 3`,
                },
              ],
              details: {
                truncation: { truncated: true },
                fullOutputPath: failSpill,
              },
              structuredContent: {
                output: "bounded",
                truncated: true,
                full_output_path: failSpill,
                exit_code: 3,
                wall_time_seconds: 0.4,
              },
              isError: true,
            };
          },
        };
      }) as unknown as CreateBashToolFunction,
    });

    expect(pass.complete).toBe(true);
    if (!pass.complete) {
      throw new Error(
        "Expected truncated checks with retained spills to pass.",
      );
    }
    expect(pass.results[0]?.exitCode).toBe(0);
    expect(pass.results[0]?.truncated).toBe(true);
    expect(pass.results[0]?.tail).toBe("pass-tail");
    expect(pass.results[0]?.spill.status).toBe("retained");
    if (pass.results[0]?.spill.status === "retained") {
      expect(
        await readFile(
          join(harness.checkpoint.directory, pass.results[0].spill.path),
          "utf8",
        ),
      ).toBe(passFullContent);
    }

    expect(pass.results[1]?.exitCode).toBe(3);
    expect(pass.results[1]?.truncated).toBe(true);
    expect(pass.results[1]?.tail).toBe("fail-tail");
    expect(pass.results[1]?.spill.status).toBe("retained");
    if (pass.results[1]?.spill.status === "retained") {
      expect(
        await readFile(
          join(harness.checkpoint.directory, pass.results[1].spill.path),
          "utf8",
        ),
      ).toBe(failFullContent);
    }

    // Model shell tracker was never modified by check execution.
    expect(modelShell.lastFailure()).toEqual({ kind: "exit", exitCode: 42 });
    await harness.ledger.close();
  });

  it("redacts raw declarations and spill paths before clipping, marks silence and truncation, and preserves 4 KiB UTF-8 unit boundaries", async () => {
    // Direct buildCheckTail unit checks.
    expect(buildCheckTail("")).toEqual({ tail: "", truncated: false });

    const exactEmoji = "🧪".repeat(1024);
    expect(Buffer.byteLength(exactEmoji, "utf8")).toBe(MAX_CHECK_TAIL_BYTES);
    expect(buildCheckTail(exactEmoji)).toEqual({
      tail: exactEmoji,
      truncated: false,
    });

    const overEmoji = `a${exactEmoji}`;
    const clippedEmoji = buildCheckTail(overEmoji);
    expect(clippedEmoji).toEqual({ tail: exactEmoji, truncated: true });
    expect(Buffer.byteLength(clippedEmoji.tail, "utf8")).toBeLessThanOrEqual(
      MAX_CHECK_TAIL_BYTES,
    );
    expect(clippedEmoji.tail).not.toContain("\uFFFD");

    // Never splits an escaped control sequence across the 4 KiB boundary.
    const boundaryEscape = `\n${"x".repeat(MAX_CHECK_TAIL_BYTES - 1)}`;
    const clippedEscape = buildCheckTail(boundaryEscape);
    expect(clippedEscape).toEqual({
      tail: "x".repeat(MAX_CHECK_TAIL_BYTES - 1),
      truncated: true,
    });

    // Escapes ANSI, bidi, zero-width, controls, and unpaired surrogates.
    const unsafeChars = "a\x1b[31m\u202e\u200b\u2028\uD800b\n";
    const escaped = buildCheckTail(unsafeChars);
    expect(escaped.truncated).toBe(false);
    expect(escaped.tail).toBe("a\\x1b[31m\\u202e\\u200b\\u2028\\ud800b\\n");

    // End-to-end redaction before clipping + silence vs literal "(no output)".
    const secretCommand = "grep -qx SECRET_SENTINEL_CMD status.txt";
    const harness = await _createCheckRunHarness({
      checks: [
        { id: "silent", command: "test -s status.txt" },
        { id: "literal-no-out", command: "grep -qx BEFORE status.txt" },
        { id: "leaky", command: secretCommand },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const fakeQuotedSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-0123456789abcdef.log",
    );
    await writeFile(fakeQuotedSpill, "must never be opened\n", "utf8");
    const retainSpy = vi.fn(retainSpill);

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainSpy,
      createBashTool: (() => {
        return {
          execute: async (_id: string, params: { command: string }) => {
            if (params.command === "test -s status.txt") {
              return _makeBashToolResult({ exitCode: 0, output: "" });
            }
            if (params.command === "grep -qx BEFORE status.txt") {
              return _makeBashToolResult({
                exitCode: 0,
                text: "(no output)",
                output: "(no output)",
              });
            }
            // Raw command and quoted spill path sit near the 4 KiB clip edge.
            const rawText = `${"z".repeat(4500)} ${secretCommand} ${fakeQuotedSpill} tail-end`;
            return _makeBashToolResult({
              exitCode: 1,
              text: rawText,
              output: rawText,
            });
          },
        };
      }) as unknown as CreateBashToolFunction,
    });

    expect(pass.complete).toBe(true);
    if (!pass.complete) {
      throw new Error("Expected sanitization pass to complete.");
    }
    expect(retainSpy).not.toHaveBeenCalled();
    expect(pass.results[0]?.tail).toBe("");
    expect(pass.results[0]?.truncated).toBe(false);
    expect(pass.results[1]?.tail).toBe("(no output)");
    expect(pass.results[1]?.truncated).toBe(false);
    expect(pass.results[2]?.truncated).toBe(true);
    expect(pass.results[2]?.tail).toContain("tail-end");
    expect(pass.results[2]?.tail).not.toContain("SECRET_SENTINEL_CMD");
    expect(pass.results[2]?.tail).not.toContain("pi-bash-0123456789abcdef");
    expect(
      Buffer.byteLength(pass.results[2]?.tail ?? "", "utf8"),
    ).toBeLessThanOrEqual(MAX_CHECK_TAIL_BYTES);
    await harness.ledger.close();
  });

  it("distinguishes scan failures and ledger storage loss without throwing", async () => {
    // 1. Scan failure before execution.
    const scanHarness = await _createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: scanHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      return _makeBashToolResult({ exitCode: 0 });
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(scanPass.complete).toBe(false);
    if (scanPass.complete) {
      throw new Error("Expected scan failure to stop pass.");
    }
    expect(scanPass.failureKind).toBe("scan-error");
    expect(execute).not.toHaveBeenCalled();
    const scanRows = await _readLedgerResults(scanHarness.ledger.path);
    expect(scanRows[0]?.failureKind).toBe("scan-error");
    expect(scanRows[0]?.beforeDigest).toBe("unknown");
    await scanHarness.ledger.close();

    // 2. Storage loss when ledger.append rejects.
    const storageHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return {
          execute: async () => {
            return _makeBashToolResult({ exitCode: 0, text: "ok" });
          },
        };
      }) as unknown as CreateBashToolFunction,
    });

    expect(storagePass.complete).toBe(false);
    if (storagePass.complete) {
      throw new Error("Expected storage failure to stop pass.");
    }
    expect(storagePass.failureKind).toBe("storage-error");
  });

  it("executes real pi createBashTool with real spill retention and real process-group abort", async () => {
    const harness = await _createCheckRunHarness({
      checks: [
        {
          id: "noisy-real",
          command: "node -e 'process.stdout.write(\"LINE\\n\".repeat(2500));'",
        },
        { id: "verify-file", command: "grep -qx BEFORE status.txt" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    const previousTmpDir = process.env["TMPDIR"];
    process.env["TMPDIR"] = harness.workspace.tmpDir;
    try {
      const baselinePass = await runChecks({
        run: harness.run,
        ledger: harness.ledger,
        phase: "baseline",
        attempt: 0,
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(baselinePass.complete).toBe(true);
      if (!baselinePass.complete) {
        throw new Error(`Real baseline pass failed: ${baselinePass.reason}`);
      }
      expect(baselinePass.results[0]?.exitCode).toBe(0);
      expect(baselinePass.results[0]?.truncated).toBe(true);
      expect(baselinePass.results[0]?.spill.status).toBe("retained");
      if (baselinePass.results[0]?.spill.status === "retained") {
        const retained = await readFile(
          join(
            harness.checkpoint.directory,
            baselinePass.results[0].spill.path,
          ),
          "utf8",
        );
        expect(retained).toBe("LINE\n".repeat(2500));
      }

      const completionPass = await runChecks({
        run: harness.run,
        ledger: harness.ledger,
        phase: "completion",
        attempt: 1,
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(completionPass.complete).toBe(true);
      if (!completionPass.complete) {
        throw new Error(
          `Real completion pass failed: ${completionPass.reason}`,
        );
      }
      await harness.ledger.finish({
        verdict: "verified",
        reason: "All checks passed on real bash.",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: completionPass.digest,
        endedAt: "2026-12-21T12:04:00.000Z",
      });
      expect(await isFresh(harness.ledger.ref)).toBe(false);
      expect(harness.ledger.acceptPublication()).toBe(true);
      expect(await isFresh(harness.ledger.ref)).toBe(true);
    } finally {
      if (previousTmpDir === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = previousTmpDir;
      }
    }

    // Real process-group abort cancels promptly without running check 2.
    const abortHarness = await _createCheckRunHarness({
      checks: [
        { id: "real-sleep", command: "sleep 30" },
        { id: "after-sleep", command: "test -s status.txt" },
      ],
    });
    const { ctx: abortCtx } = createFakeSafetyContext({
      cwd: abortHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, 150);
    try {
      const abortPass = await runChecks({
        run: abortHarness.run,
        ledger: abortHarness.ledger,
        phase: "baseline",
        attempt: 0,
        ctx: abortCtx,
        signal: controller.signal,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(abortPass.complete).toBe(false);
      if (abortPass.complete) {
        throw new Error("Expected real sleep abort to stop pass.");
      }
      expect(abortPass.failureKind).toBe("aborted");
      const rows = await _readLedgerResults(abortHarness.ledger.path);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.failureKind).toBe("aborted");
    } finally {
      clearTimeout(timer);
      await abortHarness.ledger.close();
    }
  });

  it("handles update-vs-final spill conflict, missing required spill, nonzero lost spill, missing exit code, post-scan error, and pre-settlement signal forwarding", async () => {
    // 1. Update-vs-final spill path conflict blocks retention on exit 0.
    const conflictHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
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
      }) as unknown as CreateBashToolFunction,
    });
    expect(conflictPass.complete).toBe(false);
    expect(retainConflict).not.toHaveBeenCalled();
    if (!conflictPass.complete) {
      expect(conflictPass.failureKind).toBe("spill-lost");
    }
    await conflictHarness.ledger.close();

    // 2. Missing required spill (truncated: true with no fullOutputPath).
    const missingReqHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return { execute: missingReqExecute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(missingReqPass.complete).toBe(false);
    expect(missingReqExecute).toHaveBeenCalledTimes(1);
    const missingReqRows = await _readLedgerResults(
      missingReqHarness.ledger.path,
    );
    expect(missingReqRows[0]?.exitCode).toBe(0);
    expect(missingReqRows[0]?.spill).toEqual({ status: "lost" });
    await missingReqHarness.ledger.close();

    // 3. Nonzero exit 7 with lost spill preserves exitCode 7 and stops pass.
    const nonzeroLostHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return { execute: nonzeroExecute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(nonzeroLostPass.complete).toBe(false);
    expect(nonzeroExecute).toHaveBeenCalledTimes(1);
    const nonzeroRows = await _readLedgerResults(
      nonzeroLostHarness.ledger.path,
    );
    expect(nonzeroRows[0]?.exitCode).toBe(7);
    expect(nonzeroRows[0]?.spill).toEqual({ status: "lost" });
    await nonzeroLostHarness.ledger.close();

    // 4. Thrown "Command terminated without an exit code" -> invalid-status.
    const noExitHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return {
          execute: async () => {
            throw new Error(
              "partial\n\nCommand terminated without an exit code",
            );
          },
        };
      }) as unknown as CreateBashToolFunction,
    });
    expect(noExitPass.complete).toBe(false);
    if (!noExitPass.complete) {
      expect(noExitPass.failureKind).toBe("invalid-status");
    }
    const noExitRows = await _readLedgerResults(noExitHarness.ledger.path);
    expect(noExitRows[0]?.failureKind).toBe("invalid-status");
    expect(noExitRows[0]?.tail).toBe("partial");
    await noExitHarness.ledger.close();

    // 5. Post-execution scan error fails closed and skips check 2.
    const postScanHarness = await _createCheckRunHarness({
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
      return _makeBashToolResult({ exitCode: 0, text: "ok" });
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
      createBashTool: (() => {
        return { execute: postScanExecute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(postScanPass.complete).toBe(false);
    expect(postScanExecute).toHaveBeenCalledTimes(1);
    if (!postScanPass.complete) {
      expect(postScanPass.failureKind).toBe("scan-error");
    }
    const postScanRows = await _readLedgerResults(postScanHarness.ledger.path);
    expect(postScanRows[0]?.failureKind).toBe("scan-error");
    expect(postScanRows[0]?.afterDigest).toBe("unknown");
    await postScanHarness.ledger.close();

    // 6. Combined signal propagates into ctx.ui.confirm when ctx.signal absent.
    const signalHarness = await _createCheckRunHarness({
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
      createBashTool: (() => {
        return {
          execute: async () => {
            return _makeBashToolResult({ exitCode: 0 });
          },
        };
      }) as unknown as CreateBashToolFunction,
    });
    expect(confirmSawSignal).toBe(runAbort.signal);
    expect(signalPass.complete).toBe(false);
    if (!signalPass.complete) {
      expect(signalPass.failureKind).toBe("aborted");
    }
    await signalHarness.ledger.close();
  });

  it("I5a: refuses execution when live ctx.cwd switches during a held approval", async () => {
    const harness = await _createCheckRunHarness({
      initGit: true,
      checks: [{ id: "reset", command: "git reset --hard" }],
    });
    const alienDir = join(harness.fixture.root, "alien-approval-cwd");
    await mkdir(alienDir, { recursive: true });
    const confirmEntered = _createDeferred<void>();
    const confirmRelease = _createDeferred<boolean>();
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        confirmEntered.resolve();
        return confirmRelease.promise;
      },
    });
    const execute = vi.fn(async () => {
      return _makeBashToolResult({ exitCode: 0 });
    });

    const passPromise = runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    await confirmEntered.promise;
    (ctx as unknown as { cwd: string }).cwd = alienDir;
    confirmRelease.resolve(true);

    const pass = await passPromise;
    expect(execute).not.toHaveBeenCalled();
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("I5b: refuses check 2 when live ctx.cwd switches in the interval between checks", async () => {
    const harness = await _createCheckRunHarness({
      checks: [
        { id: "first", command: "test -s status.txt" },
        { id: "second", command: "grep -qx BEFORE status.txt" },
      ],
    });
    const alienDir = join(harness.fixture.root, "alien-between-cwd");
    await mkdir(alienDir, { recursive: true });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const authorizeSpy = vi.fn(async () => {
      return {
        block: false as const,
        revalidate: async () => {
          return { ok: true as const };
        },
      };
    });
    const execute = vi.fn(async () => {
      (ctx as unknown as { cwd: string }).cwd = alienDir;
      return _makeBashToolResult({ exitCode: 0 });
    });

    const pass = await runChecks({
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
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(authorizeSpy).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("I5c: rejects pass completion when live ctx.cwd switches during the last check", async () => {
    const harness = await _createCheckRunHarness({
      checks: [{ id: "only", command: "test -s status.txt" }],
    });
    const alienDir = join(harness.fixture.root, "alien-last-cwd");
    await mkdir(alienDir, { recursive: true });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      (ctx as unknown as { cwd: string }).cwd = alienDir;
      return _makeBashToolResult({ exitCode: 0 });
    });

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("Important #3: resolves canonical cwd before revalidate with zero async cwd waits between revalidate and execute", async () => {
    const harness = await _createCheckRunHarness({
      checks: [{ id: "only", command: "test -s status.txt" }],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const order: string[] = [];
    const verifyCwd = vi.fn(async () => {
      order.push("verifyCwd");
      return { ok: true as const };
    });
    const authorizeSpy = vi.fn(async () => {
      order.push("authorize");
      return {
        block: false as const,
        revalidate: async () => {
          order.push("revalidate");
          return { ok: true as const };
        },
      };
    });
    const execute = vi.fn(async () => {
      order.push("execute");
      return _makeBashToolResult({ exitCode: 0 });
    });

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      authorize: authorizeSpy,
      verifyCwd,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return { execute };
      }) as unknown as CreateBashToolFunction,
    });

    expect(pass.complete).toBe(true);
    const revalidateIndex = order.indexOf("revalidate");
    const executeIndex = order.indexOf("execute");
    expect(revalidateIndex).toBeGreaterThan(0);
    expect(order[revalidateIndex - 1]).toBe("verifyCwd");
    expect(executeIndex).toBe(revalidateIndex + 1);
    await harness.ledger.close();

    // Synchronous ctx.cwd change during revalidate still blocks execute
    // without awaiting another async cwd lookup.
    const driftHarness = await _createCheckRunHarness({
      checks: [{ id: "only", command: "test -s status.txt" }],
    });
    const alienDir = join(driftHarness.fixture.root, "sync-reval-alien");
    await mkdir(alienDir, { recursive: true });
    const { ctx: driftCtx } = createFakeSafetyContext({
      cwd: driftHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const driftOrder: string[] = [];
    const driftVerifyCwd = vi.fn(async () => {
      driftOrder.push("verifyCwd");
      return { ok: true as const };
    });
    const driftExecute = vi.fn(async () => {
      driftOrder.push("execute");
      return _makeBashToolResult({ exitCode: 0 });
    });
    const driftPass = await runChecks({
      run: driftHarness.run,
      ledger: driftHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: driftCtx,
      verifyCwd: driftVerifyCwd,
      authorize: async () => {
        return {
          block: false as const,
          revalidate: async () => {
            driftOrder.push("revalidate");
            (driftCtx as unknown as { cwd: string }).cwd = alienDir;
            return { ok: true as const };
          },
        };
      },
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: (() => {
        return { execute: driftExecute };
      }) as unknown as CreateBashToolFunction,
    });
    expect(driftExecute).not.toHaveBeenCalled();
    expect(driftPass.complete).toBe(false);
    if (!driftPass.complete) {
      expect(driftPass.failureKind).toBe("denied");
    }
    expect(driftOrder[driftOrder.length - 1]).toBe("revalidate");
    await driftHarness.ledger.close();
  });
});
