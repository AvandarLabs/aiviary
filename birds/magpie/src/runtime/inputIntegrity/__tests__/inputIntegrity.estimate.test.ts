import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import {
  estimateInput,
  INPUT_INTEGRITY_THRESHOLDS,
} from "../inputIntegrity.ts";

/** Recursively freezes an object graph to prove inputs are never mutated. */
function _deepFreeze<TValue>(value: TValue): TValue {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    Object.values(value).forEach((nested) => {
      _deepFreeze(nested);
    });
  }
  return value;
}

describe("estimateInput", () => {
  it("counts compact JSON Unicode code points for messages and tools only", () => {
    const messages = [
      {
        role: "system",
        content: 'You are Magpie.\nKeep "quotes" and \\slashes\\.',
      },
      { role: "user", content: "Inspect 🐦🚀𐍈😀🎉 and summarize\tlines." },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"notes.md"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "Line 1\nLine 2: 🐦🚀𐍈",
      },
    ];
    const tools = [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a UTF-8 text file safely.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative file path." },
            },
            required: ["path"],
          },
        },
      },
    ];
    const payload = _deepFreeze({
      model: "inkling-2-mini-128k",
      messages,
      tools,
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 4096,
      stream: true,
    });
    const expectedCompactJson =
      '{"messages":[{"role":"system","content":"You are Magpie.\\nKeep \\"quotes\\" and \\\\slashes\\\\."},{"role":"user","content":"Inspect 🐦🚀𐍈😀🎉 and summarize\\tlines."},{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"notes.md\\"}"}}]},{"role":"tool","tool_call_id":"call_1","content":"Line 1\\nLine 2: 🐦🚀𐍈"}],"tools":[{"type":"function","function":{"name":"read","description":"Read a UTF-8 text file safely.","parameters":{"type":"object","properties":{"path":{"type":"string","description":"Relative file path."}},"required":["path"]}}}]}';
    const expectedCodePoints = Array.from(expectedCompactJson).length;
    const expectedEstimate = Math.ceil(
      expectedCodePoints / INPUT_INTEGRITY_THRESHOLDS.charsPerToken,
    );

    // Ensure astral characters distinguish code points from UTF-16 and UTF-8.
    expect(Math.ceil(expectedCompactJson.length / 4)).not.toBe(
      expectedEstimate,
    );
    expect(
      Math.ceil(Buffer.byteLength(expectedCompactJson, "utf8") / 4),
    ).not.toBe(expectedEstimate);
    expect(estimateInput(payload)).toBe(expectedEstimate);
  });

  it("counts Unicode code points without materializing an Array.from character array", () => {
    const astralText = "🐦🚀𐍈😀🎉".repeat(64);
    const payload = _deepFreeze({
      messages: [{ role: "user", content: `prefix ${astralText} suffix` }],
    });
    const expectedCompactJson = JSON.stringify({ messages: payload.messages });
    const expectedCodePoints = Array.from(expectedCompactJson).length;
    const expectedEstimate = Math.ceil(
      expectedCodePoints / INPUT_INTEGRITY_THRESHOLDS.charsPerToken,
    );

    const arrayFromSpy = vi.spyOn(Array, "from");
    try {
      expect(estimateInput(payload)).toBe(expectedEstimate);
      expect(arrayFromSpy).not.toHaveBeenCalled();
    } finally {
      arrayFromSpy.mockRestore();
    }
  });

  it("preserves JSON omission of an undefined tools member", () => {
    const baseMessages = [{ role: "user", content: "hello" }];
    const omittedToolsPayload = _deepFreeze({ messages: baseMessages });
    const undefinedToolsPayload = _deepFreeze({
      messages: baseMessages,
      tools: undefined,
    });
    const emptyToolsPayload = _deepFreeze({
      messages: baseMessages,
      tools: [],
    });
    const expectedWithoutTools =
      '{"messages":[{"role":"user","content":"hello"}]}';
    const expectedWithEmptyTools =
      '{"messages":[{"role":"user","content":"hello"}],"tools":[]}';

    expect(estimateInput(omittedToolsPayload)).toBe(
      Math.ceil(Array.from(expectedWithoutTools).length / 4),
    );
    expect(estimateInput(undefinedToolsPayload)).toBe(
      estimateInput(omittedToolsPayload),
    );
    expect(estimateInput(emptyToolsPayload)).toBe(
      Math.ceil(Array.from(expectedWithEmptyTools).length / 4),
    );
    expect(estimateInput(emptyToolsPayload)).toBeGreaterThan(
      estimateInput(omittedToolsPayload),
    );
  });

  it("ignores sampling fields and max_tokens variations", () => {
    const first = _deepFreeze({
      model: "inkling-2-mini-128k",
      messages: [{ role: "user", content: "Compare sampling parameters." }],
      temperature: 0,
      top_p: 1,
      max_tokens: 128,
      presence_penalty: 0,
    });
    const second = _deepFreeze({
      model: "inkling-2-mini-128k",
      messages: [{ role: "user", content: "Compare sampling parameters." }],
      temperature: 1.4,
      top_p: 0.25,
      max_tokens: 32768,
      seed: 42,
      stop: ["END"],
    });

    expect(estimateInput(first)).toBe(estimateInput(second));
  });

  it("rejects malformed or non-serializable payloads without leaking content", () => {
    const secretSentinel = "TOP_SECRET_PROMPT_SENTINEL_991";
    const circular: Record<string, unknown> = {
      role: "user",
      content: secretSentinel,
    };
    circular["self"] = circular;

    expect(() => {
      estimateInput(null);
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput(undefined);
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput([]);
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({});
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({ messages: "not-an-array" });
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({ messages: [], tools: null });
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({ messages: [], tools: "not-an-array" });
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({ messages: [], tools: {} });
    }).toThrow(/provider request payload/i);
    expect(() => {
      estimateInput({ messages: [{ count: 1n }] });
    }).toThrow(/serialize provider request payload/i);

    let caughtMessage = "";
    try {
      estimateInput({ messages: [circular] });
    } catch (error: unknown) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    expect(caughtMessage).toMatch(/serialize provider request payload/i);
    expect(caughtMessage).not.toContain(secretSentinel);
  });
});
