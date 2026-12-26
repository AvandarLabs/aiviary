import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ToolCallEvent,
  ToolExecutionUpdateEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createShell } from "../../shell/createShell.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";
import {
  makeReadToolCallFromPath,
  makeReadToolResultFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Extracts `details.fullOutputPath` safely from an unknown hook return value. */
function _readRetainedSpillPath(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("details" in result)) {
    return undefined;
  }
  const details = result.details;
  if (
    typeof details !== "object" ||
    details === null ||
    !("fullOutputPath" in details)
  ) {
    return undefined;
  }
  return typeof details.fullOutputPath === "string"
    ? details.fullOutputPath
    : undefined;
}

describe("bindGuards tool gates, shared checkpoints, observations, and shell bounds", () => {
  it("shares one lazily memoized checkpoint across concurrent admissions and logs metadata-only observations", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    await writeFile(join(fixture.cwd, "existing.txt"), "before\n", "utf8");

    const captureDeferred =
      createDeferred<Awaited<ReturnType<typeof capture>>>();
    const captureSpy = vi.fn(() => {
      return captureDeferred.promise;
    });
    const harness = await createGuardTestHarness({
      mode: "rpc",
      cwd: fixture.cwd,
      hasUI: true,
      bindOverrides: {
        packageDir: fixture.packageDir,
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
    const writeOne: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "w-concurrent-1",
      toolName: "write",
      input: { path: "existing.txt", content: "after-1\n" },
    };
    const editTwo: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "e-concurrent-2",
      toolName: "edit",
      input: {
        path: "existing.txt",
        edits: [{ oldText: "before", newText: "after" }],
      },
    };
    const [promiseOne, promiseTwo] = [
      harness.ext.emit("tool_call", writeOne, harness.ctxHandle.ctx),
      harness.ext.emit("tool_call", editTwo, harness.ctxHandle.ctx),
    ];
    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });

    const realWorkspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    captureDeferred.resolve(await capture(realWorkspace));
    expect(await promiseOne).toBeUndefined();
    expect(await promiseTwo).toBeUndefined();
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();

    expect(harness.ext.appendEntry).toHaveBeenCalledWith("magpie-guards", {
      kind: "rewrite",
      count: 1,
    });
    expect(harness.ext.appendEntry).toHaveBeenCalledWith("magpie-guards", {
      kind: "unread-edit",
      count: 1,
    });

    await harness.ext.emit(
      "tool_result",
      makeReadToolResultFromPath("r-1", "existing.txt"),
      harness.ctxHandle.ctx,
    );
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "e-after-read",
          toolName: "edit",
          input: {
            path: "existing.txt",
            edits: [{ oldText: "after", newText: "final" }],
          },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.ext.appendEntry).toHaveBeenCalledTimes(2);
  });

  it("denies mutations when checkpoint capture fails and reports absent/unknown baseline", async () => {
    const harness = await createGuardTestHarness({
      mode: "print",
      bindOverrides: {
        createWorkspaceFn: async () => {
          return createStubWorkspace();
        },
        authorizeFn: async () => {
          return {
            block: false,
            target: { path: "/tmp/a.txt", exists: true },
          };
        },
        captureFn: async () => {
          throw new Error("disk full");
        },
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "w-fail-cap",
          toolName: "write",
          input: { path: "a.txt", content: "x" },
        },
        harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
    expect(harness.ext.appendEntry).not.toHaveBeenCalled();

    const dupRead = makeReadToolCallFromPath("d", "x.txt");
    for (let index = 0; index < 5; index += 1) {
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx);
    }
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain(
      "checkpoint=absent (capture failed), baseline=unknown",
    );
    expect(message).toContain("checkpoint_blocks=1");
    expect(message).toContain("repetition_blocks=3");
  });

  it("hashes bash calls before timeout injection, refuses invalid timeouts, and forwards post-abort shell results", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const rawSpillPath = join(fixture.tmpDir, "pi-bash-0123456789abcdef.log");
    await writeFile(rawSpillPath, "full raw output line\n", "utf8");

    let nowMs = 0;
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        now: () => {
          return nowMs;
        },
        createWorkspaceFn: createWorkspace,
        authorizeFn: authorize,
        captureFn: capture,
        createShellFn: createShell,
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );

    const invalidBash: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "b-bad",
      toolName: "bash",
      input: { command: "echo ok", timeout: -5 },
    };
    expect(
      await harness.ext.emit("tool_call", invalidBash, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(invalidBash.input.timeout).toBe(-5);

    const bashOne: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "b-1",
      toolName: "bash",
      input: { command: "echo hi" },
    };
    expect(
      await harness.ext.emit("tool_call", bashOne, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(bashOne.input.timeout).toBe(120);

    nowMs = WALL_BUDGET_MS - 45_500;
    const bashTwo: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "b-2",
      toolName: "bash",
      input: { command: "echo hi" },
    };
    expect(
      await harness.ext.emit("tool_call", bashTwo, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(bashTwo.input.timeout).toBe(45.5);

    const bashThree: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "b-3",
      toolName: "bash",
      input: { command: "echo hi" },
    };
    expect(
      await harness.ext.emit("tool_call", bashThree, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(bashThree.input.timeout).toBeUndefined();

    nowMs = WALL_BUDGET_MS;
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("b-after", "README.md"),
        harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true, terminate: true });

    const updateEvent: ToolExecutionUpdateEvent = {
      type: "tool_execution_update",
      toolCallId: "b-2",
      toolName: "bash",
      args: { command: "echo hi" },
      partialResult: { details: { fullOutputPath: rawSpillPath } },
    };
    await harness.ext.emit(
      "tool_execution_update",
      updateEvent,
      harness.ctxHandle.ctx,
    );

    const finishEvent: ToolResultEvent = {
      type: "tool_result",
      toolCallId: "b-2",
      toolName: "bash",
      input: { command: "echo hi" },
      content: [
        {
          type: "text",
          text: `tail\n\n[Showing lines 1-1 of 10 (50.0KB limit). Full output: ${rawSpillPath}]\n\nCommand timed out after 45.5 seconds`,
        },
      ],
      details: undefined,
      isError: true,
    };
    const retainedPath = _readRetainedSpillPath(
      await harness.ext.emit("tool_result", finishEvent, harness.ctxHandle.ctx),
    );
    expect(retainedPath).toContain("/guards/run-");
    expect(retainedPath).toContain("/spills/bash-");

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const reportCall = harness.reportError.mock.calls[0]?.[0];
    expect(reportCall?.message).toContain(
      "last shell failure: timeout after 45.5s",
    );
    expect(reportCall?.message).toContain(retainedPath ?? "");
    expect(reportCall?.message).not.toContain("echo hi");
  });
});
