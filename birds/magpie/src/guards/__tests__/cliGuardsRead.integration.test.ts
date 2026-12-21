import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { createFollowUpTextResponse } from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  closeTrackedFixtures,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTrackedFixture,
  findToolExecutionEnd,
  makeReadToolCallFromOptions,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Seeds 201 entries (one directory and 200 files) inside `dirPath`. */
async function _seedDirectoryWith201Entries(dirPath: string): Promise<void> {
  await mkdir(join(dirPath, "dir-000"), { recursive: true });
  await Promise.all(
    Array.from({ length: 200 }, (_unused, index) => {
      const name = `item-${String(index + 1).padStart(3, "0")}.txt`;
      return writeFile(join(dirPath, name), `${name}\n`, "utf8");
    }),
  );
}

/** Builds scripted read steps for paging, directory listing, and errors. */
function _buildReadCheckSteps(): ScriptedChatStep[] {
  return [
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_read_paged",
          path: "paged.txt",
          offset: 11,
          limit: 5,
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_read_dir",
          path: "big-dir",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_read_missing",
          path: "missing.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_read_no_access",
          path: "no-access.txt",
        }),
      });
    },
    (req) => {
      return createFollowUpTextResponse({
        body: req.body,
        text: "READ_VERIFICATION_DONE",
      });
    },
  ];
}

/** Asserts stock read paging, sorted 200-of-201 directory, and read errors. */
function _assertReadCheckEvents(
  events: ReadonlyArray<Readonly<Record<string, unknown>>>,
): void {
  const pagedEnd = findToolExecutionEnd({
    events,
    toolCallId: "call_read_paged",
  });
  expect(pagedEnd).toMatchObject({ isError: false });
  const pagedText = readToolResultText(pagedEnd);
  expect(pagedText).toContain("line-011");
  expect(pagedText).toContain("line-015");
  expect(pagedText).not.toContain("line-010");
  expect(pagedText).not.toContain("line-016");
  expect(pagedText).toContain("offset=16");

  const dirEnd = findToolExecutionEnd({ events, toolCallId: "call_read_dir" });
  expect(dirEnd).toMatchObject({ isError: false });
  const dirText = readToolResultText(dirEnd);
  expect(dirText).toContain("dir-000/");
  expect(dirText).toContain("item-199.txt");
  expect(dirText).not.toContain("item-200.txt");
  expect(dirText).toContain("1 more entry not shown");
  expect(dirText.indexOf("dir-000/")).toBeLessThan(
    dirText.indexOf("item-001.txt"),
  );

  expect(
    findToolExecutionEnd({ events, toolCallId: "call_read_missing" }),
  ).toMatchObject({ isError: true });
  expect(
    findToolExecutionEnd({ events, toolCallId: "call_read_no_access" }),
  ).toMatchObject({ isError: true });
}

describe("Magpie real-CLI stock read behavior", () => {
  it("preserves stock file paging, sorted 200-of-201 directory listing, and missing/inaccessible errors", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const pagedLines = Array.from({ length: 120 }, (_unused, index) => {
      return `line-${String(index + 1).padStart(3, "0")}`;
    }).join("\n");
    const noAccessFile = join(fixture.project, "no-access.txt");
    await Promise.all([
      writeFile(join(fixture.project, "paged.txt"), `${pagedLines}\n`, "utf8"),
      _seedDirectoryWith201Entries(join(fixture.project, "big-dir")),
      writeFile(noAccessFile, "secret\n", "utf8"),
    ]);
    await chmod(noAccessFile, 0o000);

    try {
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session"],
        input:
          "Read paged file, 201-entry directory, missing, and unreadable.\n",
        handlers: { chat: createScriptedChatHandler(_buildReadCheckSteps()) },
      });
      expect(result.timedOut).toBe(false);
      expect(result.code, result.stderr).toBe(0);
      _assertReadCheckEvents(parseJsonLines(result.stdout));
    } finally {
      await chmod(noAccessFile, 0o600).catch(() => {});
    }
  }, 30_000);
});
