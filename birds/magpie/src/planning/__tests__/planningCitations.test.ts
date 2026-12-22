import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
  type VisibleRead,
} from "../citations.ts";
import type { Finding } from "../records/records.types.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type RecordStockReadOptions = {
  tracker: ReturnType<typeof createVisibleReadTracker>;
  toolCallId: string;
  path: string;
  offset?: number;
  limit?: number;
  text: string;
  isError?: boolean;
  details?: Record<string, unknown>;
  content?: unknown[];
};

/** Builds one valid `Finding` fixture with optional field overrides. */
function _createFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    observation: "parseDate returns null for invalid input.",
    path: "src/date.ts",
    line: 1,
    excerpt: "return null",
    ...overrides,
  };
}

/** Records one paired `tool_execution_start` and `tool_execution_end`. */
function _recordStockRead(options: Readonly<RecordStockReadOptions>): void {
  const args: Record<string, unknown> = {
    path: options.path,
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  };
  options.tracker.recordToolExecutionStart({
    type: "tool_execution_start",
    toolCallId: options.toolCallId,
    toolName: "read",
    args,
  });
  options.tracker.recordToolExecutionEnd({
    type: "tool_execution_end",
    toolCallId: options.toolCallId,
    toolName: "read",
    isError: options.isError ?? false,
    result: {
      content: options.content ?? [{ type: "text", text: options.text }],
      ...(options.details !== undefined ? { details: options.details } : {}),
    },
  });
}

describe("planningCitations visible read correlation and verification", () => {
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
    _recordStockRead({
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
          _createFinding({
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
          _createFinding({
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
          _createFinding({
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
          _createFinding({
            path: "src/paged.ts",
            line: 14,
            excerpt: "[8 more lines in file. Use offset=13 to continue.]",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);
  });

  it("handles CRLF files, embedded bare CR lines, un-normalized synthetic CR reads, and repeated lines", async () => {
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
    _recordStockRead({
      tracker,
      toolCallId: "read_crlf_1",
      path: "src/date.ts",
      offset: 3,
      limit: 1,
      text: "return null\r\n\n[3 more lines in file. Use offset=4 to continue.]",
    });
    _recordStockRead({
      tracker,
      toolCallId: "read_single_cr",
      path: "src/single-cr.ts",
      text: "foo\rbar\nbaz\n",
    });
    _recordStockRead({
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
          _createFinding({ line: 3, excerpt: "return null" }),
          _createFinding({ path: "src/single-cr.ts", line: 2, excerpt: "baz" }),
          _createFinding({ path: "src/double-cr.ts", line: 2, excerpt: "baz" }),
        ],
        reads,
      }),
    ).resolves.toBeUndefined();

    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ line: 1, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ line: 5, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/--magpie-plan/);

    // Synthetic un-normalized CRLF trailing CR must still fail line equality.
    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ line: 1, excerpt: "return null" })],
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

  it("rejects invented, unread, changed, and truncated-away excerpts and fails with remedy when no finding survives", async () => {
    const fixture = await createCheckpointTempFixture();
    await mkdir(join(fixture.cwd, "src"), { recursive: true });
    const dateFile = join(fixture.cwd, "src", "date.ts");
    await writeFile(dateFile, "export const parseDate = () => return null\n");
    await writeFile(
      join(fixture.cwd, "src", "unread.ts"),
      "export const untouched = 1;\n",
    );
    await writeFile(
      join(fixture.cwd, "src", "truncated.ts"),
      `${[
        "first visible line",
        "second visible line",
        "third truncated away",
        "[Showing lines 1-2 of 4 (50.0KB limit). Use offset=3 to continue.]",
      ].join("\n")}\n`,
    );
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plan-home"),
      create: true,
    });

    const tracker = createVisibleReadTracker();
    _recordStockRead({
      tracker,
      toolCallId: "read_date",
      path: "src/date.ts",
      text: "export const parseDate = () => return null\n",
    });
    _recordStockRead({
      tracker,
      toolCallId: "read_trunc",
      path: "src/truncated.ts",
      text: [
        "first visible line",
        "second visible line",
        "",
        "[Showing lines 1-2 of 4 (50.0KB limit). Use offset=3 to continue.]",
      ].join("\n"),
      details: {
        truncation: {
          content: "first visible line\nsecond visible line",
          truncated: true,
          truncatedBy: "bytes",
          outputLines: 2,
          firstLineExceedsLimit: false,
        },
      },
    });
    const reads = tracker.getReads();

    // Invented excerpt on a read line.
    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ line: 1, excerpt: "return undefined" })],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    // Unread file.
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "src/unread.ts",
            line: 1,
            excerpt: "untouched = 1",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    // Truncated-away line and truncation footer itself.
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "src/truncated.ts",
            line: 2,
            excerpt: "second visible line",
          }),
        ],
        reads,
      }),
    ).resolves.toBeUndefined();
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "src/truncated.ts",
            line: 3,
            excerpt: "third truncated away",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "src/truncated.ts",
            line: 4,
            excerpt:
              "[Showing lines 1-2 of 4 (50.0KB limit). Use offset=3 to continue.]",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    // Empty findings fails with remedy.
    await expect(
      verifyFindings({ scope, findings: [], reads }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    // File changed on disk after read (even when excerpt remains on line).
    await writeFile(
      dateFile,
      "export const parseDate = () => return null // edited\n",
    );
    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ line: 1, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*changed.*--magpie-plan/i);
  });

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
    // Image read must be excluded.
    _recordStockRead({
      tracker,
      toolCallId: "read_img",
      path: "src/img.png",
      text: "",
      content: [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    });
    // Error read must be excluded.
    _recordStockRead({
      tracker,
      toolCallId: "read_err",
      path: "src/date.ts",
      text: "return null\n",
      isError: true,
    });
    // First-line exceeds limit notice must be excluded.
    _recordStockRead({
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
    // Directory redirect must be excluded.
    _recordStockRead({
      tracker,
      toolCallId: "read_dir",
      path: "src/date.ts",
      text: "return null\n",
      details: { readDirRedirect: { path: "/tmp/src", entries: 1, total: 1 } },
    });
    // Duplicate toolCallId must poison and drop the read.
    _recordStockRead({
      tracker,
      toolCallId: "read_dup",
      path: "src/date.ts",
      text: "return null\n",
    });
    _recordStockRead({
      tracker,
      toolCallId: "read_dup",
      path: "src/date.ts",
      text: "return null\n",
    });
    // Oversized single read (> maxSingleReadBytes) must be excluded.
    _recordStockRead({
      tracker,
      toolCallId: "read_big",
      path: "src/date.ts",
      text: `${"a".repeat(60)}\n`,
    });
    expect(tracker.getReads()).toEqual([]);

    // Bounded retention accepts within limit and drops excess.
    _recordStockRead({
      tracker,
      toolCallId: "read_ok_1",
      path: "src/date.ts",
      text: "return null\n",
    });
    _recordStockRead({
      tracker,
      toolCallId: "read_ok_2",
      path: "src/date.ts",
      text: "return null\n",
    });
    _recordStockRead({
      tracker,
      toolCallId: "read_over_entry_cap",
      path: "src/date.ts",
      text: "return null\n",
    });
    expect(tracker.getReads()).toHaveLength(2);
    expect(tracker.getRetainedBytes()).toBeLessThanOrEqual(64);

    // Unknown end floods stay bounded under maxTrackedCallIds without accepting
    // post-cap starts.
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
    _recordStockRead({
      tracker: cappedTracker,
      toolCallId: "post_cap_read",
      path: "src/date.ts",
      text: "return null\n",
    });
    expect(cappedTracker.getReads()).toEqual([]);

    // Unsafe targets (symlink, hard link) fail even with synthetic reads.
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
          _createFinding({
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
          _createFinding({
            path: "src/hard.ts",
            line: 1,
            excerpt: "return null",
          }),
        ],
        reads: syntheticReads,
      }),
    ).rejects.toThrow(/--magpie-plan/);
  });

  it("rejects gitignored files, mixed valid+invalid findings, non-read tools, unmatched ends, and nested tool calls", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await mkdir(join(fixture.cwd, "src"), { recursive: true });
    await writeFile(join(fixture.cwd, ".gitignore"), "ignored.ts\n", "utf8");
    await writeFile(join(fixture.cwd, "src", "date.ts"), "return null\n");
    await writeFile(join(fixture.cwd, "ignored.ts"), "return null\n");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", ".gitignore", "src/date.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "seed repo"],
    });
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "plan-home"),
      create: true,
    });

    const tracker = createVisibleReadTracker();
    tracker.recordToolExecutionStart({
      type: "tool_execution_start",
      toolCallId: "bash_1",
      toolName: "bash",
      args: { command: "cat src/date.ts" },
    });
    tracker.recordToolExecutionEnd({
      type: "tool_execution_end",
      toolCallId: "bash_1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "return null\n" }] },
    });
    tracker.recordToolExecutionEnd({
      type: "tool_execution_end",
      toolCallId: "unmatched_read",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "return null\n" }] },
    });
    tracker.recordToolExecutionStart({
      type: "tool_execution_start",
      toolCallId: "nested_read",
      parentToolCallId: "parent_1",
      toolName: "read",
      args: { path: "src/date.ts" },
    });
    tracker.recordToolExecutionEnd({
      type: "tool_execution_end",
      toolCallId: "nested_read",
      parentToolCallId: "parent_1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "return null\n" }] },
    });
    expect(tracker.getReads()).toEqual([]);

    _recordStockRead({
      tracker,
      toolCallId: "real_date_read",
      path: "src/date.ts",
      text: "return null\n",
    });
    const reads = tracker.getReads();
    await expect(
      verifyFindings({
        scope,
        findings: [_createFinding({ path: "src/date.ts", line: 1 })],
        reads,
      }),
    ).resolves.toBeUndefined();

    // Mixed valid + invented finding must still reject.
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "src/date.ts",
            line: 1,
            excerpt: "return null",
          }),
          _createFinding({
            path: "src/date.ts",
            line: 1,
            excerpt: "invented excerpt",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/verification failed.*--magpie-plan/i);

    // Gitignored file rejected even with a synthetic VisibleRead.
    await expect(
      verifyFindings({
        scope,
        findings: [
          _createFinding({
            path: "ignored.ts",
            line: 1,
            excerpt: "return null",
          }),
        ],
        reads: [
          {
            toolCallId: "syn_ignored",
            path: "ignored.ts",
            startLine: 1,
            endLine: 1,
            lines: ["return null"],
          },
        ],
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);
  });
});
