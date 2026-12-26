import { constants as fsConstants } from "node:fs";
import { link, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPinnedReadOperations } from "../../../planning/pinnedReadTool/createPinnedReadOperations.ts";
import {
  TINY_PNG_BLUE,
  TINY_PNG_RED,
  admitAndExecutePlanningRead,
  asToolContext,
  createTrackedOpenSpy,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createPlanningHarness,
  planningGuardSuite,
  startPromptTurn,
} from "./bindGuardsPlanningTestHelpers.ts";
import { makeReadToolCallFromPath } from "./bindGuardsTurnTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

describe("bindGuards planning pinned image reads", () => {
  it("enforces verified handle reads for images, rejects image swaps, and closes handles on all image outcomes", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });
    await mkdir(join(fixture.cwd, "assets"), { recursive: true });
    const pngPath = join(fixture.cwd, "assets", "pixel.png");
    const corruptPngPath = join(fixture.cwd, "assets", "corrupt.png");
    await writeFile(pngPath, TINY_PNG_RED);
    // Valid PNG signature + IHDR prefix so MIME sniffs image/png, then garbage.
    await writeFile(corruptPngPath, TINY_PNG_RED.subarray(0, 24));

    // 1. Valid image read: single O_NOFOLLOW open, text-only note, closed.
    const openSpy = createTrackedOpenSpy();
    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: openSpy.openReadFileFn },
    });
    await startPromptTurn({ harness: bundle.harness, turnIndex: 0 });
    const imageResult = (await admitAndExecutePlanningRead({
      harness: bundle.harness,
      toolCallId: "pin-img-valid",
      input: { path: "assets/pixel.png" },
    })) as {
      content: Array<{
        type: string;
        text?: string;
        mimeType?: string;
        data?: string;
      }>;
      details?: { imageUnsupportedByModel?: string };
    };
    expect(imageResult.content[0]?.text).toContain(
      "Read image file [image/png]",
    );
    expect(
      imageResult.content.every((block) => {
        return block.type === "text";
      }),
    ).toBe(true);
    expect(imageResult).not.toHaveProperty("structuredContent");
    expect(imageResult.details?.imageUnsupportedByModel).toBeDefined();
    expect(openSpy.records).toHaveLength(1);
    expect(Number(openSpy.records[0]?.flags) & fsConstants.O_NOFOLLOW).toBe(
      fsConstants.O_NOFOLLOW,
    );
    expect(openSpy.records[0]?.closeCount).toBe(1);

    // 2. Corrupt image still verifies handle and closes once cleanly.
    const corruptResult = (await admitAndExecutePlanningRead({
      harness: bundle.harness,
      toolCallId: "pin-img-corrupt",
      input: { path: "assets/corrupt.png" },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(corruptResult.content[0]?.text).toContain(
      "Read image file [image/png]",
    );
    expect(openSpy.records[1]?.closeCount).toBe(1);

    // 3. Inode swap to another image after admission fails before read &
    // closes.
    const readTool = bundle.harness.ext.registeredTools.get("read")!;
    expect(
      await bundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("pin-img-swap", "assets/pixel.png"),
        bundle.harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    const swappedPng = join(fixture.cwd, "assets", "blue.tmp");
    await writeFile(swappedPng, TINY_PNG_BLUE);
    await rename(swappedPng, pngPath);
    const swapIdx = openSpy.records.length;
    await expect(
      readTool.execute(
        "pin-img-swap",
        { path: "assets/pixel.png" },
        undefined,
        undefined,
        asToolContext(bundle.harness.ctxHandle.ctx),
      ),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(openSpy.records[swapIdx]?.closeCount).toBe(1);

    // 4. Swap on disk AFTER MIME sniff serves ONLY original handle image bytes.
    await writeFile(pngPath, TINY_PNG_RED);
    const midImageSpy = createTrackedOpenSpy({
      onFirstHandleRead: async () => {
        const blueTmp = join(fixture.cwd, "assets", "blue-mid.tmp");
        await writeFile(blueTmp, TINY_PNG_BLUE);
        await rename(blueTmp, pngPath);
      },
    });
    const midImageBundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: midImageSpy.openReadFileFn },
    });
    await startPromptTurn({ harness: midImageBundle.harness, turnIndex: 0 });
    const midImageResult = (await admitAndExecutePlanningRead({
      harness: midImageBundle.harness,
      toolCallId: "pin-img-mid-swap",
      input: { path: "assets/pixel.png" },
    })) as { content: Array<{ type: string; data?: string }> };
    expect(
      midImageResult.content.every((block) => {
        return block.type === "text";
      }),
    ).toBe(true);
    expect(midImageResult).not.toHaveProperty("structuredContent");
    expect(midImageSpy.records).toHaveLength(1);
    expect(midImageSpy.records[0]?.closeCount).toBe(1);

    // 5. Hardlink added during image read fails post-read fstat & closes
    // handle.
    await writeFile(pngPath, TINY_PNG_RED);
    const hardImgAlias = join(fixture.outsideDir, "hard-pixel.png");
    const hardlinkMidSpy = createTrackedOpenSpy({
      onFirstHandleRead: async () => {
        await link(pngPath, hardImgAlias);
      },
    });
    const hardlinkMidBundle = await createPlanningHarness({
      fixture,
      planningOverrides: { openReadFileFn: hardlinkMidSpy.openReadFileFn },
    });
    await startPromptTurn({ harness: hardlinkMidBundle.harness, turnIndex: 0 });
    await expect(
      admitAndExecutePlanningRead({
        harness: hardlinkMidBundle.harness,
        toolCallId: "pin-img-mid-hardlink",
        input: { path: "assets/pixel.png" },
      }),
    ).rejects.toThrow(/Blocked planning read/i);
    expect(hardlinkMidSpy.records).toHaveLength(1);
    expect(hardlinkMidSpy.records[0]?.closeCount).toBe(1);
    await unlink(hardImgAlias).catch(() => {});
  });

  it.each([false, true])(
    "keeps original handle image bytes when a mid-read swap is %s",
    async (swapAfterSniff) => {
      const fixture = await createDateWorkspaceFixture();
      const pngPath = join(fixture.cwd, "pixel.png");
      await writeFile(pngPath, TINY_PNG_RED);
      const openSpy = createTrackedOpenSpy({
        onFirstHandleRead: async () => {
          if (swapAfterSniff) {
            const replacement = join(fixture.cwd, "blue.tmp");
            await writeFile(replacement, TINY_PNG_BLUE);
            await rename(replacement, pngPath);
          }
        },
      });
      const fileHandle = await openSpy.openReadFileFn(
        pngPath,
        fsConstants.O_RDONLY,
      );
      const { operations, closeHandle } = createPinnedReadOperations({
        fileHandle,
        openedStats: await fileHandle.stat({ bigint: true }),
        assertLive: () => {},
      });
      try {
        expect(await operations.detectImageMimeType!(pngPath)).toBe(
          "image/png",
        );
        expect(await operations.readFile(pngPath)).toEqual(TINY_PNG_RED);
      } finally {
        await closeHandle();
      }
      expect(openSpy.records[0]?.closeCount).toBe(1);
    },
  );
});
