import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { createFollowUpTextResponse } from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  buildBashToolCall,
  buildReadToolCall,
  closeTrackedFixtures,
  createGuardSseTurn,
  createScriptedChatHandler,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  measureAddedToolContentContext,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

const _TIMEOUT_LINE_COUNT = 2_005;
const _EXACT_LINE_LIMIT = 2_000;
const _EXACT_BYTE_LIMIT = 51_200;
const _MULTIBYTE_REPEAT_COUNT = 13_000;

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Extracts the `Full output: <path>` pointer from a bash tool result text. */
function _extractFullOutputPath(text: string): string | undefined {
  const match = /\. Full output: ([^\]]+)\]/.exec(text);
  return match?.[1];
}

/** Builds deterministic numbered lines (`prefix-0001\n` ...). */
function _buildNumberedLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_unused, index) => {
    return `${prefix}-${String(index + 1).padStart(4, "0")}\n`;
  }).join("");
}

/** Builds an exact 51,200-byte or 51,201-byte multi-line ASCII payload. */
function _buildExactBytePayload(extraByte: boolean): string {
  const line = `${"a".repeat(99)}\n`;
  const base = line.repeat(512);
  return extraByte ? `${base}z` : base;
}

/** Builds the node command that emits lines, spawns a delayed writer, and sleeps. */
function _buildTimeoutProcessGroupCommand(): string {
  return [
    'node -e \'const { spawn } = require("node:child_process"); ',
    `for (let i = 1; i <= ${_TIMEOUT_LINE_COUNT}; i++) { `,
    'process.stdout.write(`tout-${String(i).padStart(4, "0")}\\n`); } ',
    'spawn(process.execPath, ["-e", "setTimeout(() => require(`node:fs`).writeFileSync(`delayed-marker.txt`, `LATE`), 2500)"], { stdio: "inherit" }); ',
    "setTimeout(() => {}, 10000);'",
  ].join("");
}

/** Builds scripted bash steps for timeout, clamped timeout, and invalid 0. */
function _buildTimeoutSuiteSteps(): ScriptedChatStep[] {
  return [
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildBashToolCall({
          id: "call_bash_timeout",
          command: _buildTimeoutProcessGroupCommand(),
          timeout: 1,
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildBashToolCall({
          id: "call_bash_clamped",
          command: "echo clamped-timeout-ok",
          timeout: 900,
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildBashToolCall({
          id: "call_bash_invalid_timeout",
          command: "echo should-not-run",
          timeout: 0,
        }),
      });
    },
    (req) => {
      return createFollowUpTextResponse({
        body: req.body,
        text: "TIMEOUT_SUITE_DONE",
      });
    },
  ];
}

/** Builds scripted bash steps covering line, byte, and multibyte tail edges. */
function _buildBoundaryEdgeSteps(): ScriptedChatStep[] {
  const specs = [
    {
      id: "call_lines_2000",
      cmd: `node -e 'for (let i = 1; i <= ${_EXACT_LINE_LIMIT}; i++) process.stdout.write(\`ln-\${String(i).padStart(4, "0")}\\n\`);'`,
    },
    {
      id: "call_lines_2001",
      cmd: `node -e 'for (let i = 1; i <= ${_EXACT_LINE_LIMIT + 1}; i++) process.stdout.write(\`ln-\${String(i).padStart(4, "0")}\\n\`);'`,
    },
    {
      id: "call_bytes_51200",
      cmd: "node -e 'process.stdout.write(`${\"a\".repeat(99)}\\n`.repeat(512));'",
    },
    {
      id: "call_bytes_51201",
      cmd: "node -e 'process.stdout.write(`${`${\"a\".repeat(99)}\\n`.repeat(512)}z`);'",
    },
    {
      id: "call_multibyte_tail",
      cmd: `node -e 'process.stdout.write("🚀".repeat(${_MULTIBYTE_REPEAT_COUNT}));'`,
    },
  ] as const;
  return [
    ...specs.map((spec): ScriptedChatStep => {
      return (req) => {
        return createGuardSseTurn({
          body: req.body,
          toolCall: buildBashToolCall({ id: spec.id, command: spec.cmd }),
        });
      };
    }),
    (req) => {
      return createFollowUpTextResponse({
        body: req.body,
        text: "BOUNDARY_EDGES_DONE",
      });
    },
  ];
}

/** Asserts exact line, byte, and multibyte truncation and spill equality. */
async function _assertBoundaryEdgeEvents(
  events: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Promise<void> {
  const text2000 = readToolResultText(
    findToolExecutionEnd(events, "call_lines_2000"),
  );
  expect(_extractFullOutputPath(text2000)).toBeUndefined();
  expect(text2000).toContain("ln-2000");

  const text2001 = readToolResultText(
    findToolExecutionEnd(events, "call_lines_2001"),
  );
  expect(text2001).toContain("Showing lines 2-2001 of 2001");
  expect(await readFile(_extractFullOutputPath(text2001) ?? "", "utf8")).toBe(
    _buildNumberedLines("ln", _EXACT_LINE_LIMIT + 1),
  );

  const text51200 = readToolResultText(
    findToolExecutionEnd(events, "call_bytes_51200"),
  );
  expect(_extractFullOutputPath(text51200)).toBeUndefined();
  expect(Buffer.byteLength(text51200, "utf8")).toBe(_EXACT_BYTE_LIMIT);

  const text51201 = readToolResultText(
    findToolExecutionEnd(events, "call_bytes_51201"),
  );
  expect(text51201).toContain("50.0KB limit");
  expect(await readFile(_extractFullOutputPath(text51201) ?? "", "utf8")).toBe(
    _buildExactBytePayload(true),
  );

  const textMultibyte = readToolResultText(
    findToolExecutionEnd(events, "call_multibyte_tail"),
  );
  expect(textMultibyte).not.toContain("\uFFFD");
  expect(textMultibyte).toContain("🚀");
  expect(
    await readFile(_extractFullOutputPath(textMultibyte) ?? "", "utf8"),
  ).toBe("🚀".repeat(_MULTIBYTE_REPEAT_COUNT));
}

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
        toolCall: buildReadToolCall({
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
        toolCall: buildReadToolCall({ id: "call_read_dir", path: "big-dir" }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildReadToolCall({
          id: "call_read_missing",
          path: "missing.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildReadToolCall({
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
  const pagedEnd = findToolExecutionEnd(events, "call_read_paged");
  expect(pagedEnd).toMatchObject({ isError: false });
  const pagedText = readToolResultText(pagedEnd);
  expect(pagedText).toContain("line-011");
  expect(pagedText).toContain("line-015");
  expect(pagedText).not.toContain("line-010");
  expect(pagedText).not.toContain("line-016");
  expect(pagedText).toContain("offset=16");

  const dirEnd = findToolExecutionEnd(events, "call_read_dir");
  expect(dirEnd).toMatchObject({ isError: false });
  const dirText = readToolResultText(dirEnd);
  expect(dirText).toContain("dir-000/");
  expect(dirText).toContain("item-199.txt");
  expect(dirText).not.toContain("item-200.txt");
  expect(dirText).toContain("1 more entry not shown");
  expect(dirText.indexOf("dir-000/")).toBeLessThan(
    dirText.indexOf("item-001.txt"),
  );

  expect(findToolExecutionEnd(events, "call_read_missing")).toMatchObject({
    isError: true,
  });
  expect(findToolExecutionEnd(events, "call_read_no_access")).toMatchObject({
    isError: true,
  });
}

/** Sleeps `ms` milliseconds to verify a killed descendant never writes. */
function _waitMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

describe("Magpie real-CLI shell bounds, spill retention, and read behavior", () => {
  it("kills the process group before a delayed marker on timeout, retains byte-equal spill, and clamps/blocks timeouts", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const delayedMarker = join(fixture.project, "delayed-marker.txt");
    const expectedOutput = _buildNumberedLines("tout", _TIMEOUT_LINE_COUNT);

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Run timed-out, clamped, and invalid timeout bash commands.\n",
      timeoutMs: 30_000,
      handlers: { chat: createScriptedChatHandler(_buildTimeoutSuiteSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const events = parseJsonLines(result.stdout);
    const timeoutText = readToolResultText(
      findToolExecutionEnd(events, "call_bash_timeout"),
    );
    expect(timeoutText).toContain("Command timed out after 1 seconds");
    const spillPath = _extractFullOutputPath(timeoutText) ?? "";
    expect(spillPath).toContain(join("guards", "run-"));
    expect((await stat(spillPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(spillPath, "utf8")).toBe(expectedOutput);
    expect(
      readToolResultText(findToolExecutionEnd(events, "call_bash_clamped")),
    ).toContain("clamped-timeout-ok");
    expect(
      readToolResultText(
        findToolExecutionEnd(events, "call_bash_invalid_timeout"),
      ),
    ).toContain("invalid timeout");

    const pointerOverhead = measureAddedToolContentContext({
      body: result.chatRequests[1]?.body,
      fragment: `. Full output: ${spillPath}`,
    });
    expect(pointerOverhead.addedBytes).toBeGreaterThan(0);
    expect(pointerOverhead.addedTokens).toBeGreaterThan(0);

    await _waitMs(2_700);
    await expect(stat(delayedMarker)).rejects.toMatchObject({ code: "ENOENT" });
  }, 45_000);

  it("enforces 2,000/2,001 line edges, 51,200/51,201 byte edges, and multibyte UTF-8 tails with byte-equal spills", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Run line, byte, and multibyte tail boundary commands.\n",
      timeoutMs: 30_000,
      handlers: { chat: createScriptedChatHandler(_buildBoundaryEdgeSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    await _assertBoundaryEdgeEvents(parseJsonLines(result.stdout));
  }, 45_000);

  it("retains byte-equal nonzero exit spills after exit and includes them in stopped hand-back", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const expectedNonzero = _buildNumberedLines("err", _TIMEOUT_LINE_COUNT);
    const nonzeroCommand = `node -e 'for (let i = 1; i <= ${_TIMEOUT_LINE_COUNT}; i++) process.stdout.write(\`err-\${String(i).padStart(4, "0")}\\n\`); process.exit(7);'`;
    await writeFile(join(fixture.project, "seed.txt"), "seed\n", "utf8");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Run nonzero truncated bash command then repeat reads.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            buildBashToolCall({
              id: "call_nonzero_spill",
              command: nonzeroCommand,
            }),
          ),
          createToolCallStep(
            buildReadToolCall({ id: "call_s1", path: "seed.txt" }),
          ),
          createToolCallStep(
            buildReadToolCall({ id: "call_s2", path: "seed.txt" }),
          ),
          createToolBatchStep([
            buildReadToolCall({ id: "call_s3", path: "seed.txt" }),
            buildReadToolCall({ id: "call_s4", path: "seed.txt" }),
            buildReadToolCall({ id: "call_s5", path: "seed.txt" }),
          ]),
        ]),
      },
    });

    expect(result.code).toBe(1);
    const nonzeroEnd = findToolExecutionEnd(
      parseJsonLines(result.stdout),
      "call_nonzero_spill",
    );
    expect(nonzeroEnd).toMatchObject({ isError: true });
    const spillPath = _extractFullOutputPath(readToolResultText(nonzeroEnd));
    expect(await readFile(spillPath ?? "", "utf8")).toBe(expectedNonzero);
    expect(result.stderr).toContain("last shell failure: exit 7");
    expect(result.stderr).toContain(spillPath ?? "");
  }, 30_000);

  it("preserves stock file paging, sorted 200-of-201 directory listing, and missing/inaccessible errors", async () => {
    const fixture = await createTrackedFixture(fixtures);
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
