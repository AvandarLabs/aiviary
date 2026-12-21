import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  createStubCheckpoint,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Starts a deferred-capture real-safety harness for target-swap tests. */
async function _startDeferredCaptureHarness(
  options: Readonly<{
    mode?: "tui" | "rpc";
    confirm?: () => Promise<boolean>;
    now?: () => number;
  }> = {},
) {
  const fixture = await createSafetyTempFixture();
  suite.trackCleanup(fixture.cleanup);
  const captureDeferred = createDeferred<Awaited<ReturnType<typeof capture>>>();
  const captureSpy = vi.fn(() => {
    return captureDeferred.promise;
  });
  const harness = await createGuardTestHarness({
    mode: options.mode ?? "rpc",
    cwd: fixture.cwd,
    hasUI: true,
    confirm: options.confirm,
    bindOverrides: {
      packageDir: fixture.packageDir,
      now: options.now,
      createWorkspaceFn: createWorkspace,
      authorizeFn: authorize,
      captureFn: captureSpy,
    },
  });
  suite.trackSession(harness.session);
  await harness.ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    harness.ctxHandle.ctx,
  );
  const resolveRealCapture = async (): Promise<void> => {
    const realWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    captureDeferred.resolve(await capture(realWorkspace));
  };
  return { fixture, harness, captureSpy, resolveRealCapture };
}

describe("bindGuards post-capture target and wall-time revalidation", () => {
  it("revalidates wall-time expiry after capture without prompting a second time and tracks nonzero bash exit", async () => {
    let nowMs = 0;
    const { fixture, harness, captureSpy, resolveRealCapture } =
      await _startDeferredCaptureHarness({
        mode: "tui",
        confirm: async () => {
          return true;
        },
        now: () => {
          return nowMs;
        },
      });
    const externalWrite: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "ext-cap-wait",
      toolName: "write",
      input: {
        path: join(fixture.outsideDir, "approved.txt"),
        content: "ok",
      },
    };
    const decisionPromise = harness.ext.emit(
      "tool_call",
      externalWrite,
      harness.ctxHandle.ctx,
    );
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });

    nowMs = WALL_BUDGET_MS;
    await resolveRealCapture();

    expect(await decisionPromise).toMatchObject({
      block: true,
      terminate: true,
    });
    expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "b-exit-2",
        toolName: "bash",
        input: { command: "false" },
        content: [{ type: "text", text: "err\n\nCommand exited with code 2" }],
        details: undefined,
        structuredContent: { exit_code: 2 },
        isError: true,
      },
      harness.ctxHandle.ctx,
    );

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.notify).toHaveBeenCalledTimes(1);
    expect(harness.onOneShotFailure).not.toHaveBeenCalled();
    expect(harness.ctxHandle.shutdown).not.toHaveBeenCalled();
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("wall-time budget exhausted");
    expect(message).toContain("safety_blocks=0");
    expect(message).toContain("last shell failure: exit 2");
  });

  it("blocks an approved external write if its target swaps during checkpoint capture without prompting again", async () => {
    let nowMs = 0;
    const { fixture, harness, captureSpy, resolveRealCapture } =
      await _startDeferredCaptureHarness({
        confirm: async () => {
          return true;
        },
        now: () => {
          return nowMs;
        },
      });
    const approvedTarget = join(fixture.outsideDir, "approved.txt");
    const swappedTarget = join(fixture.outsideDir, "swapped.txt");
    await writeFile(approvedTarget, "orig\n", "utf8");
    await writeFile(swappedTarget, "secret\n", "utf8");

    const pendingDecision = harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "w-swap-ext",
        toolName: "write",
        input: { path: approvedTarget, content: "overwrite\n" },
      },
      harness.ctxHandle.ctx,
    );
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });
    await rm(approvedTarget);
    await symlink(swappedTarget, approvedTarget);
    await resolveRealCapture();

    expect(await pendingDecision).toMatchObject({ block: true });
    expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
    expect(harness.ext.appendEntry).not.toHaveBeenCalled();

    nowMs = WALL_BUDGET_MS;
    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 1, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "safety_blocks=1",
    );
  });

  it("blocks an allowed inside-workspace write alias repointed outside during checkpoint capture without prompting", async () => {
    const { fixture, harness, captureSpy, resolveRealCapture } =
      await _startDeferredCaptureHarness();
    const safeFile = join(fixture.cwd, "safe.txt");
    const aliasLink = join(fixture.cwd, "link.txt");
    const escapedTarget = join(fixture.outsideDir, "escaped.txt");
    await writeFile(safeFile, "inside\n", "utf8");
    await writeFile(escapedTarget, "outside\n", "utf8");
    await symlink(safeFile, aliasLink);

    const pendingDecision = harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "w-swap-alias",
        toolName: "write",
        input: { path: "link.txt", content: "updated\n" },
      },
      harness.ctxHandle.ctx,
    );
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });
    await rm(aliasLink);
    await symlink(escapedTarget, aliasLink);
    await resolveRealCapture();

    expect(await pendingDecision).toMatchObject({ block: true });
    expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
    expect(harness.ext.appendEntry).not.toHaveBeenCalled();
  });

  it("blocks an allowed bash redirect if its symlink target repoints outside during checkpoint capture", async () => {
    const { fixture, harness, captureSpy, resolveRealCapture } =
      await _startDeferredCaptureHarness();
    const safeFile = join(fixture.cwd, "safe.txt");
    const aliasLink = join(fixture.cwd, "out.txt");
    const escapedTarget = join(fixture.outsideDir, "escaped.txt");
    await writeFile(safeFile, "inside\n", "utf8");
    await writeFile(escapedTarget, "outside\n", "utf8");
    await symlink(safeFile, aliasLink);

    const pendingDecision = harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "b-swap-alias",
        toolName: "bash",
        input: { command: "printf hi > out.txt" },
      },
      harness.ctxHandle.ctx,
    );
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });
    await rm(aliasLink);
    await symlink(escapedTarget, aliasLink);
    await resolveRealCapture();

    expect(await pendingDecision).toMatchObject({ block: true });
    expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
  });

  it("blocks a confirmed recursive bash delete if a protected file appears during checkpoint capture without prompting again", async () => {
    const { fixture, harness, captureSpy, resolveRealCapture } =
      await _startDeferredCaptureHarness({
        confirm: async () => {
          return true;
        },
      });
    const targetDir = join(fixture.cwd, "target-dir");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "keep.txt"), "ok\n", "utf8");

    const pendingDecision = harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "b-swap-protected",
        toolName: "bash",
        input: { command: "rm -rf target-dir" },
      },
      harness.ctxHandle.ctx,
    );
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });
    await writeFile(join(targetDir, ".env"), "SECRET=1\n", "utf8");
    await resolveRealCapture();

    const decision = await pendingDecision;
    expect(decision).toMatchObject({
      block: true,
      reason: expect.stringContaining(".env"),
    });
    expect(harness.ctxHandle.confirm).toHaveBeenCalledTimes(1);
  });

  it("rechecks run ownership and remaining wall time after post-capture target revalidation before admission", async () => {
    let nowMs = 0;
    const checkpointStub = createStubCheckpoint();
    const revalidateSpy = vi.fn(async () => {
      nowMs = WALL_BUDGET_MS;
      return { ok: true as const };
    });
    const harness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        now: () => {
          return nowMs;
        },
        createWorkspaceFn: async () => {
          return createStubWorkspace();
        },
        authorizeFn: async () => {
          return {
            block: false,
            target: { path: "/tmp/a.txt", exists: false },
            revalidate: revalidateSpy,
          };
        },
        captureFn: async () => {
          return checkpointStub.checkpoint;
        },
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    const decision = await harness.ext.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "w-wall-after-reval",
        toolName: "write",
        input: { path: "a.txt", content: "x\n" },
      },
      harness.ctxHandle.ctx,
    );

    expect(revalidateSpy).toHaveBeenCalledTimes(1);
    expect(decision).toMatchObject({ block: true, terminate: true });
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    expect(harness.ext.appendEntry).not.toHaveBeenCalled();
  });
});
