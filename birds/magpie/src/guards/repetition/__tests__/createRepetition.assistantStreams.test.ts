import { describe, expect, it } from "vitest";
import { createRepetition } from "../createRepetition.ts";

/** Builds a non-periodic ASCII string of exact length `targetLength`. */
function _buildUniqueText(targetLength: number, seedPrefix = "u"): string {
  const tokenCount = Math.ceil(targetLength / 2) + 4;
  const combined = Array.from({ length: tokenCount }, (_unused, index) => {
    return `${seedPrefix}${index.toString(36)} `;
  })
    .join("")
    .slice(0, targetLength);
  return combined.endsWith(" ") ? `${combined.slice(0, -1)}Z` : combined;
}

/** Builds a primitive unit of exact length ending in distinct characters. */
function _buildPrimitiveUnit(length: number): string {
  const suffix = "qX9!";
  const bodyLength = length - suffix.length;
  return `${_buildUniqueText(bodyLength, "p")}${suffix}`;
}

function _createAssistantMessage(
  blocks: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    role: "assistant",
    content: blocks,
  };
}

describe("createRepetition assistant text and thinking stream detection", () => {
  it("detects a stride match even when unrelated text follows in the same update", () => {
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

  it("ignores period-63 or 2-copy repeats and matches period-64 repeated 3 times", () => {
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
