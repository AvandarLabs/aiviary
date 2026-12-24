import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
} from "../citationsHelpers.ts";
import { createFinding, recordStockRead } from "./citationsTestHelpers.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, open: vi.fn(original.open) };
});

afterEach(cleanupCheckpointTestFixtures);

describe("citationsHelpers rejection of invalid and gitignored findings", () => {
  it.each(["unread", "wrong excerpt"])(
    "rejects a claim with %s before opening its citation file",
    async (reason) => {
      const fixture = await createCheckpointTempFixture();
      await writeFile(join(fixture.cwd, "date.ts"), "return null\n");
      const scope = await createPlanningScope({
        cwd: fixture.cwd,
        home: join(fixture.root, "plan-home"),
        create: true,
      });
      const tracker = createVisibleReadTracker();
      if (reason === "wrong excerpt") {
        recordStockRead({
          tracker,
          toolCallId: "covered",
          path: "date.ts",
          text: "return null\n",
        });
      }
      vi.mocked(open).mockClear();
      await expect(
        verifyFindings({
          scope,
          findings: [createFinding({ path: "date.ts", excerpt: "invented" })],
          reads: tracker.getReads(),
        }),
      ).rejects.toThrow(/No grounded.*--magpie-plan/i);
      expect(open).not.toHaveBeenCalled();
    },
  );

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
    recordStockRead({
      tracker,
      toolCallId: "read_date",
      path: "src/date.ts",
      text: "export const parseDate = () => return null\n",
    });
    recordStockRead({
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

    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ line: 1, excerpt: "return undefined" })],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/unread.ts",
            line: 1,
            excerpt: "untouched = 1",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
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
          createFinding({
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
          createFinding({
            path: "src/truncated.ts",
            line: 4,
            excerpt:
              "[Showing lines 1-2 of 4 (50.0KB limit). Use offset=3 to continue.]",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    await expect(
      verifyFindings({ scope, findings: [], reads }),
    ).rejects.toThrow(/No grounded.*--magpie-plan/i);

    await writeFile(
      dateFile,
      "export const parseDate = () => return null // edited\n",
    );
    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ line: 1, excerpt: "return null" })],
        reads,
      }),
    ).rejects.toThrow(/No grounded.*changed.*--magpie-plan/i);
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

    recordStockRead({
      tracker,
      toolCallId: "real_date_read",
      path: "src/date.ts",
      text: "return null\n",
    });
    const reads = tracker.getReads();
    await expect(
      verifyFindings({
        scope,
        findings: [createFinding({ path: "src/date.ts", line: 1 })],
        reads,
      }),
    ).resolves.toBeUndefined();

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
            path: "src/date.ts",
            line: 1,
            excerpt: "return null",
          }),
          createFinding({
            path: "src/date.ts",
            line: 1,
            excerpt: "invented excerpt",
          }),
        ],
        reads,
      }),
    ).rejects.toThrow(/verification failed.*--magpie-plan/i);

    await expect(
      verifyFindings({
        scope,
        findings: [
          createFinding({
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
