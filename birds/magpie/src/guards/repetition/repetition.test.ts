import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspace } from "../safety/paths.ts";
import { createObservations } from "./observations.ts";
import { createRepetition } from "./repetition.ts";

type TempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  packageDir: string;
  childHome: string;
  cleanup: () => Promise<void>;
};

const _fixtures: TempFixture[] = [];

async function _createTempFixture(): Promise<TempFixture> {
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-repetition-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, "workspace");
  const birdHome = join(root, "bird-home");
  const launchDirectory = join(birdHome, "launch-0123456789abcdef");
  const packageDir = join(launchDirectory, "package");
  const childHome = join(launchDirectory, "home");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
  ]);
  const fixture: TempFixture = {
    root,
    cwd,
    birdHome,
    packageDir,
    childHome,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
  _fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(
    _fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
});

/** Builds a non-periodic ASCII string of exact length `targetLength`. */
function _buildUniqueText(targetLength: number, seedPrefix = "u"): string {
  const tokenCount = Math.ceil(targetLength / 2) + 4;
  const combined = Array.from({ length: tokenCount }, (_unused, index) => {
    return `${seedPrefix}${index.toString(36)} `;
  })
    .join("")
    .slice(0, targetLength);
  if (combined.endsWith(" ")) {
    return `${combined.slice(0, -1)}Z`;
  }
  return combined;
}

/** Builds a primitive unit of exact length ending in distinct characters. */
function _buildPrimitiveUnit(length: number): string {
  const suffix = "qX9!";
  const bodyLength = length - suffix.length;
  return `${_buildUniqueText(bodyLength, "p")}${suffix}`;
}

function _createReadCall(
  filePath: string,
  toolCallId = "tc-read",
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId,
    toolName: "read",
    input: { path: filePath },
  };
}

function _createWriteCall(
  filePath: string,
  content = "updated\n",
  toolCallId = "tc-write",
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId,
    toolName: "write",
    input: { path: filePath, content },
  };
}

function _createEditCall(
  filePath: string,
  toolCallId = "tc-edit",
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId,
    toolName: "edit",
    input: {
      path: filePath,
      edits: [{ oldText: "before", newText: "after" }],
    },
  };
}

function _createCustomCall(
  toolName: string,
  input: Record<string, unknown>,
  toolCallId = "tc-custom",
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId,
    toolName,
    input,
  };
}

function _createAssistantMessage(
  blocks: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    role: "assistant",
    content: blocks,
  };
}

function _createReadResult(
  options: Readonly<{
    path: string;
    isError?: boolean;
    details?: unknown;
  }>,
): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: "tc-read-result",
    toolName: "read",
    input: { path: options.path },
    content: [{ type: "text", text: "file contents" }],
    isError: options.isError ?? false,
    details: options.details as never,
  };
}

function _createFakePi(): {
  pi: Pick<ExtensionAPI, "appendEntry">;
  entries: Array<{ customType: string; data: unknown }>;
  appendEntry: ReturnType<typeof vi.fn>;
} {
  const entries: Array<{ customType: string; data: unknown }> = [];
  const appendEntry = vi.fn((customType: string, data?: unknown) => {
    entries.push({ customType, data });
  });
  return {
    pi: { appendEntry },
    entries,
    appendEntry,
  };
}

describe("createRepetition tool call loop detection", () => {
  it("blocks occurrence three onward and stops on the third block", () => {
    const loops = createRepetition();
    const call = Object.freeze({
      ..._createReadCall("src/app.ts"),
      input: Object.freeze({ path: "src/app.ts" }),
    });

    expect([call, call, call, call, call].map(loops.attempt)).toEqual([
      "allow",
      "allow",
      "block",
      "block",
      "stop",
    ]);
  });

  it("third block survives window eviction across different digests", () => {
    const loops = createRepetition();
    const callAlpha = _createReadCall("alpha.ts");
    const callBeta = _createReadCall("beta.ts");
    const callGamma = _createReadCall("gamma.ts");

    expect(loops.attempt(callAlpha)).toBe("allow");
    expect(loops.attempt(callAlpha)).toBe("allow");
    expect(loops.attempt(callAlpha)).toBe("block");

    Array.from({ length: 12 }, (_unused, index) => {
      return expect(
        loops.attempt(_createReadCall(`filler-a-${index}.ts`)),
      ).toBe("allow");
    });

    expect(loops.attempt(callBeta)).toBe("allow");
    expect(loops.attempt(callBeta)).toBe("allow");
    expect(loops.attempt(callBeta)).toBe("block");

    Array.from({ length: 12 }, (_unused, index) => {
      return expect(
        loops.attempt(_createReadCall(`filler-b-${index}.ts`)),
      ).toBe("allow");
    });

    expect(loops.attempt(callGamma)).toBe("allow");
    expect(loops.attempt(callGamma)).toBe("allow");
    expect(loops.attempt(callGamma)).toBe("stop");
  });

  it("sorts object keys recursively, preserves array order, and separates tool names", () => {
    const loops = createRepetition();
    const first = _createCustomCall("inspect", {
      zeta: 1,
      alpha: { second: true, first: [{ right: 2, left: 1 }] },
      optionalField: undefined,
    });
    const reordered = _createCustomCall("inspect", {
      alpha: { first: [{ left: 1, right: 2 }], second: true },
      zeta: 1,
    });
    const reversedArray = _createCustomCall("inspect", {
      alpha: { first: [{ left: 2, right: 1 }], second: true },
      zeta: 1,
    });
    const otherTool = _createCustomCall("other", {
      alpha: { first: [{ left: 1, right: 2 }], second: true },
      zeta: 1,
    });

    expect(loops.attempt(first)).toBe("allow");
    expect(loops.attempt(reordered)).toBe("allow");
    expect(loops.attempt(reversedArray)).toBe("allow");
    expect(loops.attempt(otherTool)).toBe("allow");
    expect(loops.attempt(reordered)).toBe("block");

    const arrayLoops = createRepetition();
    const forward = _createCustomCall("batch", { items: ["a", "b"] });
    const backward = _createCustomCall("batch", { items: ["b", "a"] });
    expect(arrayLoops.attempt(forward)).toBe("allow");
    expect(arrayLoops.attempt(backward)).toBe("allow");
    expect(arrayLoops.attempt(forward)).toBe("allow");
    expect(arrayLoops.attempt(backward)).toBe("allow");
    expect(arrayLoops.attempt(forward)).toBe("block");

    const boundaryLoops = createRepetition();
    const separatorName = _createCustomCall('tool::{"a":1}', {});
    const plainName = _createCustomCall("tool", { a: 1 });
    expect(boundaryLoops.attempt(separatorName)).toBe("allow");
    expect(boundaryLoops.attempt(plainName)).toBe("allow");
    expect(boundaryLoops.attempt(separatorName)).toBe("allow");
    expect(boundaryLoops.attempt(plainName)).toBe("allow");

    const cyclicInput: Record<string, unknown> = { label: "loop" };
    cyclicInput.self = cyclicInput;
    const cyclicLoops = createRepetition();
    const cyclicCall = _createCustomCall("cyclic", cyclicInput);
    expect(
      [cyclicCall, cyclicCall, cyclicCall].map(cyclicLoops.attempt),
    ).toEqual(["allow", "allow", "block"]);
  });

  it("enforces exact 12-call window boundaries at positions 12 and 13", () => {
    const catchesAtTwelve = createRepetition();
    const target = _createReadCall("target.ts");
    expect(catchesAtTwelve.attempt(target)).toBe("allow");
    expect(catchesAtTwelve.attempt(target)).toBe("allow");
    Array.from({ length: 9 }, (_unused, index) => {
      return expect(
        catchesAtTwelve.attempt(_createReadCall(`other-${index}.ts`)),
      ).toBe("allow");
    });
    expect(catchesAtTwelve.attempt(target)).toBe("block");

    const evictsAtThirteen = createRepetition();
    expect(evictsAtThirteen.attempt(target)).toBe("allow");
    expect(evictsAtThirteen.attempt(target)).toBe("allow");
    Array.from({ length: 10 }, (_unused, index) => {
      return expect(
        evictsAtThirteen.attempt(_createReadCall(`evict-${index}.ts`)),
      ).toBe("allow");
    });
    expect(evictsAtThirteen.attempt(target)).toBe("allow");
  });

  it("counts blocked attempts and same-batch calls in admission order", () => {
    const blockedCounted = createRepetition();
    const target = _createReadCall("stuck.ts");
    expect(blockedCounted.attempt(target)).toBe("allow");
    expect(blockedCounted.attempt(target)).toBe("allow");
    expect(blockedCounted.attempt(target)).toBe("block");
    Array.from({ length: 9 }, (_unused, index) => {
      return expect(
        blockedCounted.attempt(_createReadCall(`pad-${index}.ts`)),
      ).toBe("allow");
    });
    // Blocked 3rd attempt stayed in window, so this call sees 3 copies in 12.
    expect(blockedCounted.attempt(target)).toBe("block");

    const mixedBatch = createRepetition();
    const batchCalls: ToolCallEvent[] = [
      _createReadCall("unique.ts", "tc-1"),
      _createReadCall("same.ts", "tc-2"),
      _createReadCall("same.ts", "tc-3"),
      _createReadCall("same.ts", "tc-4"),
      _createReadCall("same.ts", "tc-5"),
      _createReadCall("same.ts", "tc-6"),
    ];
    expect(batchCalls.map(mixedBatch.attempt)).toEqual([
      "allow",
      "allow",
      "allow",
      "block",
      "block",
      "stop",
    ]);
  });

  it("catches the next call after two cycles of length 2, 3, and 4", () => {
    const callA = _createReadCall("a.ts");
    const callB = _createReadCall("b.ts");
    const callC = _createReadCall("c.ts");
    const callD = _createReadCall("d.ts");

    const cycleTwo = createRepetition();
    expect([callA, callB, callA, callB, callA].map(cycleTwo.attempt)).toEqual([
      "allow",
      "allow",
      "allow",
      "allow",
      "block",
    ]);

    const cycleThree = createRepetition();
    expect(
      [callA, callB, callC, callA, callB, callC, callA].map(cycleThree.attempt),
    ).toEqual(["allow", "allow", "allow", "allow", "allow", "allow", "block"]);

    const cycleFour = createRepetition();
    expect(
      [callA, callB, callC, callD, callA, callB, callC, callD, callA].map(
        cycleFour.attempt,
      ),
    ).toEqual([
      "allow",
      "allow",
      "allow",
      "allow",
      "allow",
      "allow",
      "allow",
      "allow",
      "block",
    ]);
  });

  it("clears history and block streak only on verified progress", () => {
    const loops = createRepetition();
    const call = _createReadCall("retry.ts");

    expect([call, call, call, call].map(loops.attempt)).toEqual([
      "allow",
      "allow",
      "block",
      "block",
    ]);

    loops.progress();

    expect([call, call, call, call, call].map(loops.attempt)).toEqual([
      "allow",
      "allow",
      "block",
      "block",
      "stop",
    ]);
  });
});

describe("createRepetition assistant text and thinking stream detection", () => {
  it("stride match followed by unrelated text in the same update", () => {
    const loops = createRepetition();
    const unit = _buildPrimitiveUnit(64);
    const repeatBlock = unit.repeat(3);
    const prefixLength = 300 - repeatBlock.length;
    const prefix = _buildUniqueText(prefixLength, "pre");
    const unrelatedTail = ` ${_buildUniqueText(140, "tail")}`;
    expect(unit).toHaveLength(64);
    expect(`${prefix}${repeatBlock}`).toHaveLength(300);
    const message = _createAssistantMessage([
      { type: "text", text: `${prefix}${repeatBlock}${unrelatedTail}` },
    ]);

    expect(loops.matches({ message, final: false })).toBe(true);
  });

  it("detects a match at a later crossed stride inside one large or incremental update", () => {
    const unit = _buildPrimitiveUnit(64);
    const repeatBlock = unit.repeat(3);

    const singleJumpLoops = createRepetition();
    const prefix = _buildUniqueText(600 - repeatBlock.length, "big");
    const unrelatedTail = ` ${_buildUniqueText(450, "end")}`;
    const largeMessage = _createAssistantMessage([
      { type: "text", text: `${prefix}${repeatBlock}${unrelatedTail}` },
    ]);
    expect(
      singleJumpLoops.matches({ message: largeMessage, final: false }),
    ).toBe(true);

    const incrementalLoops = createRepetition();
    const firstChunk = _buildUniqueText(350, "inc");
    expect(
      incrementalLoops.matches({
        message: _createAssistantMessage([{ type: "text", text: firstChunk }]),
        final: false,
      }),
    ).toBe(false);
    const midPrefix = `${firstChunk}${_buildUniqueText(600 - firstChunk.length - repeatBlock.length, "mid")}`;
    expect(
      incrementalLoops.matches({
        message: _createAssistantMessage([
          { type: "text", text: `${midPrefix}${repeatBlock}${unrelatedTail}` },
        ]),
        final: false,
      }),
    ).toBe(true);
  });

  it("pins 63 vs 64 primitive period and 2 vs 3 copies", () => {
    const unit63 = _buildPrimitiveUnit(63);
    const unit64 = _buildPrimitiveUnit(64);

    const loops63 = createRepetition();
    const prefix63 = _buildUniqueText(300 - unit63.length * 3, "s");
    const message63 = _createAssistantMessage([
      { type: "text", text: `${prefix63}${unit63.repeat(3)}` },
    ]);
    expect(loops63.matches({ message: message63, final: false })).toBe(false);
    expect(loops63.matches({ message: message63, final: true })).toBe(false);

    const loopsTwoCopies = createRepetition();
    const prefixTwo = _buildUniqueText(300 - unit64.length * 2, "t");
    const messageTwoCopies = _createAssistantMessage([
      { type: "text", text: `${prefixTwo}${unit64.repeat(2)}` },
    ]);
    expect(
      loopsTwoCopies.matches({ message: messageTwoCopies, final: false }),
    ).toBe(false);
    expect(
      loopsTwoCopies.matches({ message: messageTwoCopies, final: true }),
    ).toBe(false);

    const loops64 = createRepetition();
    const prefix64 = _buildUniqueText(300 - unit64.length * 3, "m");
    const message64 = _createAssistantMessage([
      { type: "text", text: `${prefix64}${unit64.repeat(3)}` },
    ]);
    expect(loops64.matches({ message: message64, final: false })).toBe(true);
  });

  it("normalizes whitespace and excludes short structural rows and tool arguments", () => {
    const unit = _buildPrimitiveUnit(64);
    const spacedCopy = unit.replace(/ /g, "\n  \t ");
    const whitespaceLoops = createRepetition();
    const whitespaceMessage = _createAssistantMessage([
      { type: "text", text: `  ${unit}${spacedCopy}${unit}  ` },
    ]);
    expect(
      whitespaceLoops.matches({ message: whitespaceMessage, final: true }),
    ).toBe(true);

    const tableRow = "| column-a | column-b | column-c | ";
    const tableLoops = createRepetition();
    const tableMessage = _createAssistantMessage([
      { type: "text", text: tableRow.repeat(20) },
    ]);
    expect(tableLoops.matches({ message: tableMessage, final: false })).toBe(
      false,
    );
    expect(tableLoops.matches({ message: tableMessage, final: true })).toBe(
      false,
    );

    const toolArgsLoops = createRepetition();
    const toolArgsMessage = _createAssistantMessage([
      { type: "text", text: "Applying change now." },
      {
        type: "toolCall",
        id: "tc-1",
        name: "write",
        arguments: { path: "out.txt", content: unit.repeat(6) },
      },
    ]);
    expect(
      toolArgsLoops.matches({ message: toolArgsMessage, final: false }),
    ).toBe(false);
    expect(
      toolArgsLoops.matches({ message: toolArgsMessage, final: true }),
    ).toBe(false);
  });

  it("detects thinking-only repeats and respects the 6,000-character window", () => {
    const unit64 = _buildPrimitiveUnit(64);
    const thinkingLoops = createRepetition();
    const thinkingPrefix = _buildUniqueText(300 - unit64.length * 3, "th");
    const thinkingMessage = _createAssistantMessage([
      { type: "thinking", thinking: `${thinkingPrefix}${unit64.repeat(3)}` },
    ]);
    expect(
      thinkingLoops.matches({ message: thinkingMessage, final: false }),
    ).toBe(true);

    const unit2001 = _buildPrimitiveUnit(2001);
    const tooWideLoops = createRepetition();
    const tooWideMessage = _createAssistantMessage([
      { type: "text", text: unit2001.repeat(3) },
    ]);
    expect(
      tooWideLoops.matches({ message: tooWideMessage, final: false }),
    ).toBe(false);
    expect(tooWideLoops.matches({ message: tooWideMessage, final: true })).toBe(
      false,
    );

    const unit2000 = _buildPrimitiveUnit(2000);
    const exactWindowLoops = createRepetition();
    const exactWindowMessage = _createAssistantMessage([
      {
        type: "text",
        text: `${_buildUniqueText(300, "lead")}${unit2000.repeat(3)}`,
      },
    ]);
    expect(
      exactWindowLoops.matches({ message: exactWindowMessage, final: false }),
    ).toBe(true);

    const oldRepeatLoops = createRepetition();
    const oldRepeatMessage = _createAssistantMessage([
      {
        type: "text",
        text: `${unit64.repeat(3)} ${_buildUniqueText(6100, "far")}`,
      },
    ]);
    expect(
      oldRepeatLoops.matches({ message: oldRepeatMessage, final: false }),
    ).toBe(false);
    expect(
      oldRepeatLoops.matches({ message: oldRepeatMessage, final: true }),
    ).toBe(false);
  });

  it("resets the cursor per message and catches final-only 192-character repeats", () => {
    const unit = _buildPrimitiveUnit(64);
    const loops = createRepetition();

    const firstMessage = _createAssistantMessage([
      { type: "text", text: _buildUniqueText(350, "msg1") },
    ]);
    expect(loops.matches({ message: firstMessage, final: false })).toBe(false);

    const subStrideTail = _createAssistantMessage([
      {
        type: "text",
        text: `${_buildUniqueText(350, "msg1")}${unit.repeat(3)}`,
      },
    ]);
    expect(loops.matches({ message: subStrideTail, final: false })).toBe(false);
    expect(loops.matches({ message: subStrideTail, final: true })).toBe(true);

    loops.startMessage();

    const finalOnly = _createAssistantMessage([
      { type: "text", text: unit.repeat(3) },
    ]);
    expect(loops.matches({ message: finalOnly, final: false })).toBe(false);
    expect(loops.matches({ message: finalOnly, final: true })).toBe(true);

    loops.startMessage();

    const userMessage = {
      role: "user",
      content: [
        {
          type: "text",
          text: `${_buildUniqueText(108, "usr")}${unit.repeat(3)}`,
        },
      ],
    };
    expect(loops.matches({ message: userMessage, final: false })).toBe(false);

    const secondAssistant = _createAssistantMessage([
      {
        type: "text",
        text: `${_buildUniqueText(108, "asst")}${unit.repeat(3)}`,
      },
    ]);
    expect(loops.matches({ message: secondAssistant, final: false })).toBe(
      true,
    );
  });
});

describe("createObservations read credit and shadow logging", () => {
  it("logs rewrite for existing-target writes and unread-edit for unread edits with counters only", async () => {
    const fixture = await _createTempFixture();
    const existingPath = join(fixture.cwd, "existing.ts");
    const newPath = join(fixture.cwd, "created.ts");
    await writeFile(existingPath, "before\n", "utf8");

    const { pi, entries } = _createFakePi();
    const observations = createObservations({ pi, cwd: fixture.cwd });

    observations.admit({
      event: _createWriteCall("created.ts"),
      target: { path: newPath, exists: false },
    });
    expect(entries).toEqual([]);

    observations.admit({
      event: _createWriteCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createEditCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createWriteCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createEditCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });

    expect(entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
      { customType: "magpie-guards", data: { kind: "rewrite", count: 2 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 2 } },
    ]);
  });

  it("suppresses unread-edit after a successful stock file read across path aliases with workspace and cwd modes", async () => {
    const fixture = await _createTempFixture();
    const spaceDirectory = join(fixture.cwd, "dir name");
    const realFile = join(spaceDirectory, "sample.ts");
    const symlinkAlias = join(fixture.cwd, "alias.ts");
    const urlFile = join(fixture.cwd, "via-url.ts");
    const homeFile = join(fixture.childHome, "from-home.ts");
    const cwdOnlyFile = join(fixture.cwd, "cwd-only.ts");
    const cwdOnlyLink = join(fixture.cwd, "cwd-link.ts");
    await mkdir(spaceDirectory, { recursive: true });
    await Promise.all([
      writeFile(realFile, "before\n", "utf8"),
      writeFile(urlFile, "before\n", "utf8"),
      writeFile(homeFile, "before\n", "utf8"),
      writeFile(cwdOnlyFile, "before\n", "utf8"),
    ]);
    await Promise.all([
      symlink(realFile, symlinkAlias),
      symlink(cwdOnlyFile, cwdOnlyLink),
    ]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const workspaceFakePi = _createFakePi();
    const workspaceObservations = createObservations({
      pi: workspaceFakePi.pi,
      cwd: fixture.cwd,
      workspace,
    });

    await workspaceObservations.read(_createReadResult({ path: "@alias.ts" }));
    await workspaceObservations.read(
      _createReadResult({ path: pathToFileURL(urlFile).href }),
    );
    await workspaceObservations.read(
      _createReadResult({ path: "~/from-home.ts" }),
    );

    workspaceObservations.admit({
      event: _createEditCall("dir\u00A0name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    workspaceObservations.admit({
      event: _createEditCall("via-url.ts"),
      target: { path: urlFile, exists: true },
    });
    workspaceObservations.admit({
      event: _createEditCall("~/from-home.ts"),
      target: { path: homeFile, exists: true },
    });
    expect(workspaceFakePi.entries).toEqual([]);

    if (workspace.isCaseInsensitive) {
      workspaceObservations.admit({
        event: _createEditCall("DIR NAME/SAMPLE.TS"),
        target: { path: join(spaceDirectory, "SAMPLE.TS"), exists: true },
      });
      expect(workspaceFakePi.entries).toEqual([]);
    }

    // Prior read does not suppress shadow rewrite logging for write calls.
    workspaceObservations.admit({
      event: _createWriteCall("dir name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    expect(workspaceFakePi.entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
    ]);

    // Default `{ pi, cwd }` mode resolves aliases and isolates per-run state.
    const cwdFakePi = _createFakePi();
    const cwdObservations = createObservations({
      pi: cwdFakePi.pi,
      cwd: fixture.cwd,
      homeDir: fixture.childHome,
    });
    await cwdObservations.read(_createReadResult({ path: "@cwd-link.ts" }));
    await cwdObservations.read(_createReadResult({ path: "~/from-home.ts" }));
    await cwdObservations.read(
      _createReadResult({ path: "dir\u00A0name/sample.ts" }),
    );
    cwdObservations.admit({
      event: _createEditCall("cwd-only.ts"),
      target: { path: cwdOnlyFile, exists: true },
    });
    cwdObservations.admit({
      event: _createEditCall("~/from-home.ts"),
      target: { path: homeFile, exists: true },
    });
    cwdObservations.admit({
      event: _createEditCall("dir name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    expect(cwdFakePi.entries).toEqual([]);

    // Fresh per-run observer starts without prior run read credit.
    const nextRunFakePi = _createFakePi();
    const nextRunObservations = createObservations({
      pi: nextRunFakePi.pi,
      cwd: fixture.cwd,
    });
    nextRunObservations.admit({
      event: _createEditCall("cwd-only.ts"),
      target: { path: cwdOnlyFile, exists: true },
    });
    expect(nextRunFakePi.entries).toEqual([
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
    ]);
  });

  it("gives no read credit for failed reads, directories, read-dir-redirect, bash, or prior writes", async () => {
    const fixture = await _createTempFixture();
    const targetFile = join(fixture.cwd, "app.ts");
    const subdirectory = join(fixture.cwd, "folder");
    const directoryLink = join(fixture.cwd, "folder-link");
    await writeFile(targetFile, "before\n", "utf8");
    await mkdir(subdirectory, { recursive: true });
    await symlink(subdirectory, directoryLink);

    const { pi, entries } = _createFakePi();
    const observations = createObservations({ pi, cwd: fixture.cwd });

    await observations.read(
      _createReadResult({ path: "app.ts", isError: true }),
    );
    await observations.read(_createReadResult({ path: "folder" }));
    await observations.read(_createReadResult({ path: "folder-link" }));
    await observations.read(
      _createReadResult({
        path: "app.ts",
        details: {
          readDirRedirect: { path: subdirectory, entries: 1, total: 1 },
        },
      }),
    );
    await observations.read({
      type: "tool_result",
      toolCallId: "tc-bash",
      toolName: "bash",
      input: { command: "cat app.ts" },
      content: [{ type: "text", text: "before\n" }],
      isError: false,
      details: undefined,
    });

    observations.admit({
      event: _createWriteCall("app.ts"),
      target: { path: targetFile, exists: true },
    });
    observations.admit({
      event: _createEditCall("app.ts"),
      target: { path: targetFile, exists: true },
    });
    expect(entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
    ]);
  });

  it("swallows logger throws and read resolution failures without disrupting calls", async () => {
    const fixture = await _createTempFixture();
    const targetFile = join(fixture.cwd, "safe.ts");
    const danglingLink = join(fixture.cwd, "dangling.ts");
    await writeFile(targetFile, "before\n", "utf8");
    await symlink(join(fixture.cwd, "missing-target.ts"), danglingLink);

    const throwingAppendEntry = vi.fn(() => {
      throw new Error("appendEntry failed");
    });
    const observations = createObservations({
      pi: { appendEntry: throwingAppendEntry },
      cwd: fixture.cwd,
    });

    await expect(
      observations.read(_createReadResult({ path: "missing.ts" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "dangling.ts" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "file://invalid.host/x" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "bad\0path.ts" })),
    ).resolves.toBeUndefined();

    expect(() => {
      observations.admit({
        event: _createEditCall("safe.ts"),
        target: { path: targetFile, exists: true },
      });
    }).not.toThrow();
    expect(() => {
      observations.admit({
        event: _createWriteCall("safe.ts"),
        target: { path: targetFile, exists: true },
      });
    }).not.toThrow();
    expect(() => {
      observations.admit({
        event: _createEditCall("safe.ts"),
        target: undefined,
      });
    }).not.toThrow();

    expect(throwingAppendEntry).toHaveBeenCalledTimes(2);
    expect(throwingAppendEntry).toHaveBeenNthCalledWith(1, "magpie-guards", {
      kind: "unread-edit",
      count: 1,
    });
    expect(throwingAppendEntry).toHaveBeenNthCalledWith(2, "magpie-guards", {
      kind: "rewrite",
      count: 1,
    });
  });
});
