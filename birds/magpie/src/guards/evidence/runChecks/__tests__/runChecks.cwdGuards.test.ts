import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  createDeferred,
  makeBashToolResult,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks live cwd verification guards", () => {
  it("refuses execution when live ctx.cwd switches during a held approval", async () => {
    const harness = await createCheckRunHarness({
      initGit: true,
      checks: [{ id: "reset", command: "git reset --hard" }],
    });
    const alienDir = join(harness.fixture.root, "alien-approval-cwd");
    await mkdir(alienDir, { recursive: true });
    const confirmEntered = createDeferred<void>();
    const confirmRelease = createDeferred<boolean>();
    const { ctx, setCwd } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "tui",
      hasUI: true,
      confirm: async () => {
        confirmEntered.resolve();
        return confirmRelease.promise;
      },
    });
    const execute = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0 });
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
      createBashTool: () => {
        return { execute };
      },
    });

    await confirmEntered.promise;
    setCwd(alienDir);
    confirmRelease.resolve(true);

    const pass = await passPromise;
    expect(execute).not.toHaveBeenCalled();
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("refuses check 2 when live ctx.cwd switches in the interval between checks", async () => {
    const harness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "test -s status.txt" },
        { id: "second", command: "grep -qx BEFORE status.txt" },
      ],
    });
    const alienDir = join(harness.fixture.root, "alien-between-cwd");
    await mkdir(alienDir, { recursive: true });
    const { ctx, setCwd } = createFakeSafetyContext({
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
      setCwd(alienDir);
      return makeBashToolResult({ exitCode: 0 });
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
      createBashTool: () => {
        return { execute };
      },
    });

    expect(authorizeSpy).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("rejects pass completion when live ctx.cwd switches during the last check", async () => {
    const harness = await createCheckRunHarness({
      checks: [{ id: "only", command: "test -s status.txt" }],
    });
    const alienDir = join(harness.fixture.root, "alien-last-cwd");
    await mkdir(alienDir, { recursive: true });
    const { ctx, setCwd } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const execute = vi.fn(async () => {
      setCwd(alienDir);
      return makeBashToolResult({ exitCode: 0 });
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
      createBashTool: () => {
        return { execute };
      },
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(pass.complete).toBe(false);
    if (!pass.complete) {
      expect(pass.failureKind).toBe("denied");
    }
    await harness.ledger.close();
  });

  it("resolves canonical cwd before revalidate with zero async cwd waits between revalidate and execute", async () => {
    const harness = await createCheckRunHarness({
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
      return makeBashToolResult({ exitCode: 0 });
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
      createBashTool: () => {
        return { execute };
      },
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
    const driftHarness = await createCheckRunHarness({
      checks: [{ id: "only", command: "test -s status.txt" }],
    });
    const alienDir = join(driftHarness.fixture.root, "sync-reval-alien");
    await mkdir(alienDir, { recursive: true });
    const { ctx: driftCtx, setCwd: setDriftCwd } = createFakeSafetyContext({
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
      return makeBashToolResult({ exitCode: 0 });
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
            setDriftCwd(alienDir);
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
      createBashTool: () => {
        return { execute: driftExecute };
      },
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
