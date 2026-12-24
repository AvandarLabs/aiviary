import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { link, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const _execFileAsync = promisify(execFile);
import {
  admitAndExecutePlanningRead,
  asToolContext,
  createTrackedOpenSpy,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createPlanningHarness,
  expectZeroSideEffectCalls,
  planningGuardSuite,
  startPromptTurn,
} from "./bindGuardsPlanningTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

describe("bindGuards planning pinned text reads", () => {
  it("serves text reads exclusively from one verified O_NOFOLLOW handle, rejects open-time swaps, and closes handles on all outcomes", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });
    const outsideSecret = join(fixture.outsideDir, "secret.txt");
    await writeFile(outsideSecret, "OUTSIDE_SECRET_DO_NOT_READ\n", "utf8");
    const pagedLines = Array.from({ length: 12 }, (_unused, index) => {
      return `line-${index + 1}`;
    }).join("\n");
    await writeFile(join(fixture.cwd, "src", "paged.ts"), `${pagedLines}\n`);
    await writeFile(join(fixture.cwd, "src", "empty.ts"), "", "utf8");

    const openSpy = createTrackedOpenSpy();
    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: openSpy.openReadFileFn },
    });
    const { harness } = bundle;
    await startPromptTurn({ harness, turnIndex: 0 });

    // 1. Normal paged text read uses one O_NOFOLLOW open and closes once.
    const pagedResult = (await admitAndExecutePlanningRead({
      harness,
      toolCallId: "pin-text-paged",
      input: { path: "src/paged.ts", offset: 4, limit: 2 },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(pagedResult.content[0]?.text).toContain("line-4\nline-5");
    expect(pagedResult.content[0]?.text).toContain("Use offset=6 to continue.");
    expect(openSpy.records).toHaveLength(1);
    expect(Number(openSpy.records[0]?.flags) & fsConstants.O_NOFOLLOW).toBe(
      fsConstants.O_NOFOLLOW,
    );
    expect(openSpy.records[0]?.closeCount).toBe(1);

    // 2. Empty regular file succeeds and closes once.
    const emptyResult = (await admitAndExecutePlanningRead({
      harness,
      toolCallId: "pin-text-empty",
      input: { path: "src/empty.ts" },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(emptyResult.content[0]?.text).toBe("");
    expect(openSpy.records[1]?.closeCount).toBe(1);

    // 3. Offset beyond EOF rejects with stock error and still closes handle.
    await expect(
      admitAndExecutePlanningRead({
        harness,
        toolCallId: "pin-text-oob",
        input: { path: "src/date.ts", offset: 99 },
      }),
    ).rejects.toThrow(/Offset 99 is beyond end of file/i);
    expect(openSpy.records[2]?.closeCount).toBe(1);

    // 4. Pre-aborted and mid-read aborted signals reject and close handles.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      admitAndExecutePlanningRead({
        harness,
        toolCallId: "pin-text-aborted",
        input: { path: "src/date.ts" },
        signal: aborted.signal,
      }),
    ).rejects.toThrow(/aborted/i);

    const midAbortController = new AbortController();
    const midAbortSpy = createTrackedOpenSpy({
      onFirstHandleRead: async () => {
        midAbortController.abort();
      },
    });
    const midAbortBundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: midAbortSpy.openReadFileFn },
    });
    await startPromptTurn({ harness: midAbortBundle.harness, turnIndex: 0 });
    await expect(
      admitAndExecutePlanningRead({
        harness: midAbortBundle.harness,
        toolCallId: "pin-text-mid-abort",
        input: { path: "src/paged.ts" },
        signal: midAbortController.signal,
      }),
    ).rejects.toThrow(/aborted/i);
    expect(midAbortSpy.records).toHaveLength(1);
    expect(midAbortSpy.records[0]?.closeCount).toBe(1);

    // 5. Unadmitted, replayed, and argument-tampered calls fail without open.
    const opensBeforeBypass = openSpy.records.length;
    const readTool = harness.ext.registeredTools.get("read")!;
    await expect(
      readTool.execute(
        "never-admitted",
        { path: "src/date.ts" },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    await expect(
      readTool.execute(
        "pin-text-paged",
        { path: "src/paged.ts", offset: 4, limit: 2 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "tamper-id",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 1 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await expect(
      readTool.execute(
        "tamper-id",
        { path: "src/paged.ts", offset: 1, limit: 1 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(openSpy.records).toHaveLength(opensBeforeBypass);

    // 6. Symlink swap AFTER admission fails at O_NOFOLLOW open.
    const datePath = join(fixture.cwd, "src", "date.ts");
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "swap-open-symlink",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 2 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await unlink(datePath);
    await symlink(outsideSecret, datePath);
    await expect(
      readTool.execute(
        "swap-open-symlink",
        { path: "src/date.ts", offset: 1, limit: 2 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);

    // 7. Hardlink added AFTER admission fails fstat nlink===1 and closes
    // handle.
    await unlink(datePath);
    await writeFile(datePath, "export function parseDate() { return null; }\n");
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "swap-open-hardlink",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 3 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    const hardAlias = join(fixture.outsideDir, "hard-alias.ts");
    await link(datePath, hardAlias);
    const hardlinkOpenIndex = openSpy.records.length;
    await expect(
      readTool.execute(
        "swap-open-hardlink",
        { path: "src/date.ts", offset: 1, limit: 3 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(openSpy.records[hardlinkOpenIndex]?.closeCount).toBe(1);
    await unlink(hardAlias);

    // 8. Inode swap AFTER admission fails fstat identity check and closes
    // handle.
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "swap-open-inode",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 4 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    const swappedFile = join(fixture.cwd, "src", "swapped.tmp");
    await writeFile(swappedFile, "SWAPPED_INODE_SECRET\n", "utf8");
    await rename(swappedFile, datePath);
    const inodeOpenIndex = openSpy.records.length;
    await expect(
      readTool.execute(
        "swap-open-inode",
        { path: "src/date.ts", offset: 1, limit: 4 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(openSpy.records[inodeOpenIndex]?.closeCount).toBe(1);

    // 9. Parent-directory symlink swap AFTER admission fails containment check.
    await writeFile(datePath, "export function parseDate() { return null; }\n");
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "swap-parent-dir",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 5 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    const movedSrc = join(fixture.outsideDir, "moved-src");
    await rename(join(fixture.cwd, "src"), movedSrc);
    await symlink(movedSrc, join(fixture.cwd, "src"));
    await expect(
      readTool.execute(
        "swap-parent-dir",
        { path: "src/date.ts", offset: 1, limit: 5 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    await unlink(join(fixture.cwd, "src"));
    await rename(movedSrc, join(fixture.cwd, "src"));

    // 10. FIFO swap AFTER admission fails fstat regular-file check without
    // hang.
    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "swap-open-fifo",
          toolName: "read",
          input: { path: "src/date.ts", offset: 1, limit: 6 },
        },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await unlink(datePath);
    await _execFileAsync("mkfifo", [datePath]);
    const fifoOpenIndex = openSpy.records.length;
    await expect(
      readTool.execute(
        "swap-open-fifo",
        { path: "src/date.ts", offset: 1, limit: 6 },
        undefined,
        undefined,
        asToolContext(harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    if (openSpy.records[fifoOpenIndex] !== undefined) {
      expect(openSpy.records[fifoOpenIndex]?.closeCount).toBe(1);
    }
    await unlink(datePath);
    await writeFile(datePath, "ORIGINAL_VERIFIED_BYTES\n", "utf8");

    // 11. Path swap AFTER sniff read still serves ONLY verified handle bytes.
    const midReadSpy = createTrackedOpenSpy({
      onFirstHandleRead: async () => {
        await unlink(datePath);
        await symlink(outsideSecret, datePath);
      },
    });
    const midReadBundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: midReadSpy.openReadFileFn },
    });
    await startPromptTurn({ harness: midReadBundle.harness, turnIndex: 0 });
    const served = (await admitAndExecutePlanningRead({
      harness: midReadBundle.harness,
      toolCallId: "mid-read-text-swap",
      input: { path: "src/date.ts" },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(served.content[0]?.text).toBe("ORIGINAL_VERIFIED_BYTES\n");
    expect(served.content[0]?.text).not.toContain("OUTSIDE_SECRET");
    expect(midReadSpy.records).toHaveLength(1);
    expect(midReadSpy.records[0]?.closeCount).toBe(1);
    expectZeroSideEffectCalls(bundle);
  });
});
