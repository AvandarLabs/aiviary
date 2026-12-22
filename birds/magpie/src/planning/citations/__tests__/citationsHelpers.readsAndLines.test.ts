import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
} from "../citationsHelpers.ts";
import { createFinding, recordStockRead } from "./citationsTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("citationsHelpers visible read paging and line endings", () => {
  it("accepts line 12 for offset:11, limit:2 while rejecting lines 10, 13, and the paging footer", async () => {
    const fixture = await createCheckpointTempFixture();
    const lines = Array.from({ length: 20 }, (_unused, index) => {
      const lineNo = index + 1;
      if (lineNo === 14) {
        return "[8 more lines in file. Use offset=13 to continue.]";
      }
      return `line-${String(lineNo).padStart(2, "0")} value`;
    });
    await mkdir(join(fixture.cwd, "src"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "src", "paged.ts"),
      `${lines.join("\n")}\n`,
      "utf8",
    );
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plan-home"),
      create: true,
    });

    const tracker = createVisibleReadTracker();
    recordStockRead({
      tracker,
      toolCallId: "read_paged_1",
      path: "src/paged.ts",
      offset: 11,
      limit: 2,
      text: [
        "line-11 value",
        "line-12 value",
        "",
        "[8 more lines in file. Use offset=13 to continue.]",
      ].join("\n"),
    });

    const reads = tracker.getReads();
    expect(reads).toEqual([
      {
        toolCallId: "read_paged_1",
        path: "src/paged.ts",
        startLine: 11,
        endLine: 12,
        lines: ["line-11 value", "line-12 value"],
      },
    ]);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/paged.ts",
            line: 12,
            excerpt: "line-12 value",
          }),
        ],
        reads,
      }),
    ).resolves.toBeUndefined();

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/paged.ts",
            line: 10,
            excerpt: "line-10 value",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/paged.ts",
            line: 13,
            excerpt: "line-13 value",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/paged.ts",
            line: 14,
            excerpt: "[8 more lines in file. Use offset=13 to continue.]",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);
  });

  it("normalizes CRLF files, preserves embedded bare CR lines, and rejects un-normalized synthetic CR reads and repeated lines", async () => {
    const fixture = await createCheckpointTempFixture();
    await mkdir(join(fixture.cwd, "src"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "src", "date.ts"),
      "return null\r\nconst x = 1;\r\nreturn null\r\nconst y = 2;\r\nreturn null\r\n",
      "utf8",
    );
    await writeFile(
      join(fixture.cwd, "src", "single-cr.ts"),
      "foo\rbar\nbaz\n",
      "utf8",
    );
    await writeFile(
      join(fixture.cwd, "src", "double-cr.ts"),
      "foo\r\r\nbaz\n",
      "utf8",
    );
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plan-home"),
      create: true,
    });

    const tracker = createVisibleReadTracker();
    recordStockRead({
      tracker,
      toolCallId: "read_crlf_1",
      path: "src/date.ts",
      offset: 3,
      limit: 1,
      text: "return null\r\n\n[3 more lines in file. Use offset=4 to continue.]",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_single_cr",
      path: "src/single-cr.ts",
      text: "foo\rbar\nbaz\n",
    });
    recordStockRead({
      tracker,
      toolCallId: "read_double_cr",
      path: "src/double-cr.ts",
      text: "foo\r\r\nbaz\n",
    });

    const reads = tracker.getReads();
    expect(reads[0]).toEqual({
      toolCallId: "read_crlf_1",
      path: "src/date.ts",
      startLine: 3,
      endLine: 3,
      lines: ["return null"],
    });

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({ line: 3, excerpt: "return null" }),
          createFinding({ path: "src/single-cr.ts", line: 2, excerpt: "baz" }),
          createFinding({ path: "src/double-cr.ts", line: 2, excerpt: "baz" }),
        ],
        reads,
      }),
    ).resolves.toBeUndefined();

    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ line: 1, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ line: 5, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    // Synthetic un-normalized CRLF trailing CR must still fail line equality.
    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ line: 1, excerpt: "return null" })],
        reads: [
          {
            toolCallId: "syn_unnormalized_cr",
            path: "src/date.ts",
            startLine: 1,
            endLine: 1,
            lines: ["return null\r"],
          },
        ],
      }),
    ).rejects.toThrow(/changed.*--magpie-plan/i);
  });
});
