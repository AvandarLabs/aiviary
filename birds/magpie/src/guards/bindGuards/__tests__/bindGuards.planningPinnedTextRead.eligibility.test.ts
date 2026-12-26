import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asToolContext,
  createTrackedOpenSpy,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createPlanningHarness,
  planningGuardSuite,
  startPromptTurn,
} from "./bindGuardsPlanningTestHelpers.ts";
import type { PlanningHarnessBundle } from "./bindGuardsPlanningTestHelpers.ts";
import { makeReadToolCallFromPath } from "./bindGuardsTurnTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

/** Admits a read and returns its deferred executor for intervening edits. */
async function _admitRead(
  options: Readonly<{ bundle: PlanningHarnessBundle; path: string }>,
): Promise<() => Promise<unknown>> {
  const { harness } = options.bundle;
  await startPromptTurn({ harness, turnIndex: 0 });
  expect(
    await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("eligibility-read", options.path),
      harness.ctxHandle.ctx,
    ),
  ).toBeUndefined();
  const readTool = harness.ext.registeredTools.get("read")!;
  return () => {
    return readTool.execute(
      "eligibility-read",
      { path: options.path },
      undefined,
      undefined,
      asToolContext(harness.ctxHandle.ctx),
    );
  };
}

describe("bindGuards planning pinned text read execution eligibility", () => {
  it("blocks newly excluded untracked files without reading bytes and closes the handle", async () => {
    const fixture = await createDateWorkspaceFixture({ git: true });
    await writeFile(join(fixture.cwd, "src", "untracked.ts"), "PRIVATE\n");
    const onFirstHandleRead = vi.fn(async () => {});
    const openSpy = createTrackedOpenSpy({ onFirstHandleRead });
    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: openSpy.openReadFileFn },
    });
    const execute = await _admitRead({ bundle, path: "src/untracked.ts" });
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "src/untracked.ts\n",
    );
    await expect(execute()).rejects.toThrow(/Blocked planning read/i);
    expect(onFirstHandleRead).not.toHaveBeenCalled();
    expect(openSpy.records).toHaveLength(1);
    expect(openSpy.records[0]?.closeCount).toBe(1);
  });

  it("uses a fresh parent check when a nested repo marker appears during open", async () => {
    const fixture = await createDateWorkspaceFixture({ git: true });
    const onFirstHandleRead = vi.fn(async () => {});
    const openSpy = createTrackedOpenSpy({ onFirstHandleRead });
    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        openReadFileFn: async (...args) => {
          const handle = await openSpy.openReadFileFn(...args);
          await mkdir(join(fixture.cwd, "src", ".git"));
          return handle;
        },
      },
    });
    const execute = await _admitRead({ bundle, path: "src/date.ts" });
    await expect(execute()).rejects.toThrow(/Blocked planning read/i);
    expect(onFirstHandleRead).not.toHaveBeenCalled();
    expect(openSpy.records).toHaveLength(1);
    expect(openSpy.records[0]?.closeCount).toBe(1);
  });

  it("keeps tracked files eligible when an ignore rule is added after admission", async () => {
    const fixture = await createDateWorkspaceFixture({ git: true });
    const openSpy = createTrackedOpenSpy();
    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: openSpy.openReadFileFn },
    });
    const execute = await _admitRead({ bundle, path: "src/date.ts" });
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "src/date.ts\n",
    );
    await expect(execute()).resolves.toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("return null") }],
    });
    expect(openSpy.records).toHaveLength(1);
    expect(openSpy.records[0]?.closeCount).toBe(1);
  });
});
