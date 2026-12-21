import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createRepetition } from "../createRepetition.ts";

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

function _createCustomCall(
  options: Readonly<{
    toolName: string;
    input: Record<string, unknown>;
    toolCallId?: string;
  }>,
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: options.toolCallId ?? "tc-custom",
    toolName: options.toolName,
    input: options.input,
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

  it("stops on the third block even after window eviction across digests", () => {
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
    const first = _createCustomCall({
      toolName: "inspect",
      input: {
        zeta: 1,
        alpha: { second: true, first: [{ right: 2, left: 1 }] },
        optionalField: undefined,
      },
    });
    const reordered = _createCustomCall({
      toolName: "inspect",
      input: {
        alpha: { first: [{ left: 1, right: 2 }], second: true },
        zeta: 1,
      },
    });
    const reversedArray = _createCustomCall({
      toolName: "inspect",
      input: {
        alpha: { first: [{ left: 2, right: 1 }], second: true },
        zeta: 1,
      },
    });
    const otherTool = _createCustomCall({
      toolName: "other",
      input: {
        alpha: { first: [{ left: 1, right: 2 }], second: true },
        zeta: 1,
      },
    });

    expect(loops.attempt(first)).toBe("allow");
    expect(loops.attempt(reordered)).toBe("allow");
    expect(loops.attempt(reversedArray)).toBe("allow");
    expect(loops.attempt(otherTool)).toBe("allow");
    expect(loops.attempt(reordered)).toBe("block");

    const arrayLoops = createRepetition();
    const forward = _createCustomCall({
      toolName: "batch",
      input: { items: ["a", "b"] },
    });
    const backward = _createCustomCall({
      toolName: "batch",
      input: { items: ["b", "a"] },
    });
    expect(arrayLoops.attempt(forward)).toBe("allow");
    expect(arrayLoops.attempt(backward)).toBe("allow");
    expect(arrayLoops.attempt(forward)).toBe("allow");
    expect(arrayLoops.attempt(backward)).toBe("allow");
    expect(arrayLoops.attempt(forward)).toBe("block");

    const boundaryLoops = createRepetition();
    const separatorName = _createCustomCall({
      toolName: 'tool::{"a":1}',
      input: {},
    });
    const plainName = _createCustomCall({ toolName: "tool", input: { a: 1 } });
    expect(boundaryLoops.attempt(separatorName)).toBe("allow");
    expect(boundaryLoops.attempt(plainName)).toBe("allow");
    expect(boundaryLoops.attempt(separatorName)).toBe("allow");
    expect(boundaryLoops.attempt(plainName)).toBe("allow");

    const cyclicInput: Record<string, unknown> = { label: "loop" };
    cyclicInput.self = cyclicInput;
    const cyclicLoops = createRepetition();
    const cyclicCall = _createCustomCall({
      toolName: "cyclic",
      input: cyclicInput,
    });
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
