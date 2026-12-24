import { execFile } from "node:child_process";
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import type { VisibleRead } from "../citations.types.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
} from "../citationsHelpers.ts";
import { createFinding, recordStockRead } from "./citationsTestHelpers.ts";

const _execFileAsync = promisify(execFile);

afterEach(cleanupCheckpointTestFixtures);

describe("citationsHelpers tracker exclusions and retention bounds", () => {
  it("verifies a newline-heavy file and rejects an overlong changed line with a bounded heap", async () => {
    const fixture = await createCheckpointTempFixture();
    const childPath = fileURLToPath(
      new URL("./verifyCitationsWithLimitedHeap.ts", import.meta.url),
    );
    const result = await _execFileAsync(
      process.execPath,
      [childPath, fixture.cwd, join(fixture.root, "plan-home")],
      {
        env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=64" },
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      },
    );
    expect(result.stdout).toBe("verified bounded citations\n");
  }, 30_000);

  it("excludes images, errors, first-line truncation notices, duplicate call IDs, directory redirects, and enforces retention bounds", async () => {
    const fixture = await createCheckpointTempFixture();
    await mkdir(join(fixture.cwd, "src"), { recursive: true });
    await writeFile(join(fixture.cwd, "src", "date.ts"), "return null\n");
    await writeFile(join(fixture.cwd, "src", "img.png"), "Read image file\n");
    await writeFile(
      join(fixture.cwd, "src", "wide.txt"),
      "[Line 1 is 60.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' src/wide.txt | head -c 51200]\n",
    );
    await symlink(
      join(fixture.cwd, "src", "date.ts"),
      join(fixture.cwd, "src", "alias.ts"),
    );
    await link(
      join(fixture.cwd, "src", "date.ts"),
      join(fixture.cwd, "src", "hard.ts"),
    );
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plan-home"),
      create: true,
    });

    const tracker = createVisibleReadTracker({
      maxEntries: 2,
      maxTotalBytes: 64,
      maxSingleReadBytes: 48,
    });
    recordStockRead({
      tracker,
      toolCallId: "read_img",
      path: "src/img.png",
      text: "",
      content: [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    });
    recordStockRead({
      tracker,
      toolCallId: "read_err",
      path: "src/date.ts",
      text: "return null\n",
      isError: true,
    });
    recordStockRead({
      tracker,
      toolCallId: "read_wide",
      path: "src/wide.txt",
      text: "[Line 1 is 60.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' src/wide.txt | head -c 51200]",
      details: {
        truncation: {
          content: "",
          truncated: true,
          truncatedBy: "bytes",
          outputLines: 0,
          firstLineExceedsLimit: true,
        },
      },
    });
    recordStockRead({
      tracker,
      toolCallId: "read_dir",
      path: "src/date.ts",
      text: "return null\n",
      details: { readDirRedirect: { path: "/tmp/src", entries: 1, total: 1 } },
    });
    recordStockRead({
      tracker,
      toolCallId: "read_dup",
      path: "src/date.ts",
      text: "return null\n",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_dup",
      path: "src/date.ts",
      text: "return null\n",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_big",
      path: "src/date.ts",
      text: `${"a".repeat(60)}\n`,
    });
    expect(tracker.getReads()).toEqual([]);

    recordStockRead({
      tracker,
      toolCallId: "read_ok_1",
      path: "src/date.ts",
      text: "return null\n",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_ok_2",
      path: "src/date.ts",
      text: "return null\n",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_over_entry_cap",
      path: "src/date.ts",
      text: "return null\n",
    });
    expect(tracker.getReads()).toHaveLength(2);
    expect(tracker.getRetainedBytes()).toBeLessThanOrEqual(64);

    const cappedTracker = createVisibleReadTracker({ maxTrackedCallIds: 3 });
    Array.from({ length: 10 }, (_unused, index) => {
      cappedTracker.recordToolExecutionEnd({
        type: "tool_execution_end",
        toolCallId: `unknown_end_${index}`,
        toolName: "read",
        isError: false,
        result: { content: [{ type: "text", text: "return null\n" }] },
      });
    });
    recordStockRead({
      tracker: cappedTracker,
      toolCallId: "post_cap_read",
      path: "src/date.ts",
      text: "return null\n",
    });
    expect(cappedTracker.getReads()).toEqual([]);

    const syntheticReads: VisibleRead[] = [
      {
        toolCallId: "syn_alias",
        path: "src/alias.ts",
        startLine: 1,
        endLine: 1,
        lines: ["return null"],
      },
      {
        toolCallId: "syn_hard",
        path: "src/hard.ts",
        startLine: 1,
        endLine: 1,
        lines: ["return null"],
      },
    ];
    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/alias.ts",
            line: 1,
            excerpt: "return null",
          }),
        ],
        reads: syntheticReads,
      }),
    ).rejects.toThrow(/--magpie-plan/);
    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/hard.ts",
            line: 1,
            excerpt: "return null",
          }),
        ],
        reads: syntheticReads,
      }),
    ).rejects.toThrow(/--magpie-plan/);
  });
});
