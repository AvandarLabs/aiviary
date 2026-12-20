import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import {
  createAccounting,
  estimateInput,
  INPUT_INTEGRITY_THRESHOLDS,
  verifyCounts,
} from "./inputIntegrity.ts";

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

/** Builds a request payload whose estimate equals at least `targetTokens`. */
function _buildPayloadForTargetTokens(targetTokens: number): {
  messages: Array<{ role: string; content: string }>;
} {
  const basePayload = { messages: [{ role: "user", content: "" }] };
  const baseLength = Array.from(JSON.stringify(basePayload)).length;
  const neededChars = Math.max(0, targetTokens * 4 - baseLength);
  return {
    messages: [{ role: "user", content: "a".repeat(neededChars) }],
  };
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

describe("verifyCounts", () => {
  it("enforces exact relative and absolute floor truncation boundaries", () => {
    const truncatedAtRelative = verifyCounts({
      estimate: 10000,
      raw: 7000,
      usage: { input: 5000, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(truncatedAtRelative.kind).toBe("possible input truncation");
    expect(truncatedAtRelative).toMatchObject({
      estimate: 10000,
      raw: 7000,
      reported: 7000,
      shortfall: 3000,
      threshold: 3000,
    });

    const verifiedAboveRelative = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 5001, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(verifiedAboveRelative.kind).toBe("verified");
    expect(verifiedAboveRelative).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 7001,
      reported: 7001,
      shortfall: 2999,
      threshold: 3000,
    });

    const truncatedAtFloor = verifyCounts({
      estimate: 5000,
      raw: 2952,
      usage: { input: 2952, cacheRead: 0, cacheWrite: 0 },
    });
    expect(truncatedAtFloor.kind).toBe("possible input truncation");
    expect(truncatedAtFloor).toMatchObject({
      estimate: 5000,
      raw: 2952,
      reported: 2952,
      shortfall: 2048,
      threshold: 2048,
    });

    const verifiedAboveFloor = verifyCounts({
      estimate: 5000,
      raw: 2953,
      usage: { input: 2953, cacheRead: 0, cacheWrite: 0 },
    });
    expect(verifiedAboveFloor.kind).toBe("verified");
    expect(verifiedAboveFloor).toEqual({
      kind: "verified",
      estimate: 5000,
      raw: 2953,
      reported: 2953,
      shortfall: 2047,
      threshold: 2048,
    });
  });

  it("handles non-integral relative thresholds, larger reports, and gross shortfalls", () => {
    // 6827 * 0.3 = 2048.1 -> ceil = 2049
    expect(
      verifyCounts({
        estimate: 6827,
        raw: 4778,
        usage: { input: 4778, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      shortfall: 2049,
      threshold: 2049,
    });
    expect(
      verifyCounts({
        estimate: 6827,
        raw: 4779,
        usage: { input: 4779, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 6827,
      raw: 4779,
      reported: 4779,
      shortfall: 2048,
      threshold: 2049,
    });

    // 10001 * 0.3 = 3000.3 -> ceil = 3001
    expect(
      verifyCounts({
        estimate: 10001,
        raw: 7000,
        usage: { input: 7000, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      shortfall: 3001,
      threshold: 3001,
    });
    expect(
      verifyCounts({
        estimate: 10001,
        raw: 7001,
        usage: { input: 7001, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 10001,
      raw: 7001,
      reported: 7001,
      shortfall: 3000,
      threshold: 3001,
    });

    // Larger report than estimate is not a truncation signal.
    expect(
      verifyCounts({
        estimate: 10000,
        raw: 14500,
        usage: { input: 14500, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 14500,
      reported: 14500,
      shortfall: -4500,
      threshold: 3000,
    });

    // Gross shortfall fails with possible input truncation.
    expect(
      verifyCounts({
        estimate: 12000,
        raw: 1,
        usage: { input: 1, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      estimate: 12000,
      raw: 1,
      reported: 1,
      shortfall: 11999,
      threshold: 3600,
    });
  });

  it("accepts fully cached inputs and ignores output token variations", () => {
    const lowOutput = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: {
        input: 0,
        cacheRead: 7001,
        cacheWrite: 0,
        output: 1,
        totalTokens: 7002,
      },
    });
    const highOutput = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: {
        input: 0,
        cacheRead: 7001,
        cacheWrite: 0,
        output: 32000,
        totalTokens: 39001,
      },
    });

    expect(lowOutput).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 7001,
      reported: 7001,
      shortfall: 2999,
      threshold: 3000,
    });
    expect(highOutput).toEqual(lowOutput);
  });

  it("rejects cache double counting and conflicting raw/final counts", () => {
    const doubleCount = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 7001, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(doubleCount.kind).toBe("input unverified");
    expect(doubleCount.raw).toBe(7001);
    expect(doubleCount.reported).toBe(9001);

    const conflicting = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 7000, cacheRead: 0, cacheWrite: 0 },
    });
    expect(conflicting.kind).toBe("input unverified");
    expect(conflicting.raw).toBe(7001);
    expect(conflicting.reported).toBe(7000);
  });

  it("rejects zero, unsafe, negative, string, fractional, and missing counts", () => {
    const invalidCases: Array<{
      label: string;
      estimate: unknown;
      raw: unknown;
      usage: unknown;
    }> = [
      {
        label: "zero total",
        estimate: 5000,
        raw: 0,
        usage: { input: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "unsafe reconstructed sum",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER,
        usage: { input: Number.MAX_SAFE_INTEGER, cacheRead: 1, cacheWrite: 0 },
      },
      {
        label: "unsafe sum across all three counters",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER,
        usage: {
          input: Number.MAX_SAFE_INTEGER - 1,
          cacheRead: 1,
          cacheWrite: 1,
        },
      },
      {
        label: "negative raw",
        estimate: 5000,
        raw: -1,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "negative cacheRead compensating input",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7002, cacheRead: -1, cacheWrite: 0 },
      },
      {
        label: "negative cacheWrite",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7002, cacheRead: 0, cacheWrite: -1 },
      },
      {
        label: "string raw",
        estimate: 5000,
        raw: "5000",
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "string input",
        estimate: 5000,
        raw: 5000,
        usage: { input: "5000", cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "fractional raw",
        estimate: 5000,
        raw: 5000.5,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "fractional counters summing to integer",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7000.5, cacheRead: 0.5, cacheWrite: 0 },
      },
      {
        label: "missing raw",
        estimate: 5000,
        raw: undefined,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "missing usage",
        estimate: 5000,
        raw: 5000,
        usage: undefined,
      },
      {
        label: "missing cacheWrite",
        estimate: 5000,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0 },
      },
      {
        label: "missing estimate",
        estimate: undefined,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "non-positive estimate",
        estimate: 0,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "unsafe raw integer",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER + 1,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "NaN raw",
        estimate: 5000,
        raw: Number.NaN,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "Infinity input",
        estimate: 5000,
        raw: Number.POSITIVE_INFINITY,
        usage: { input: Number.POSITIVE_INFINITY, cacheRead: 0, cacheWrite: 0 },
      },
    ];

    invalidCases.forEach((testCase) => {
      const result = verifyCounts({
        estimate: testCase.estimate,
        raw: testCase.raw,
        usage: testCase.usage,
      });
      expect(result.kind, testCase.label).toBe("input unverified");
    });
  });
});

describe("createAccounting", () => {
  it("ignores chunks without usage and null placeholders, tracking last top-level prompt_tokens", () => {
    const accounting = createAccounting();
    const payload = _buildPayloadForTargetTokens(10000);
    const estimate = accounting.begin(payload);

    accounting.observe({ choices: [{ delta: { content: "hi" } }] });
    accounting.observe({
      choices: [{ delta: { content: " there" } }],
      usage: null,
    });
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: 5000, completion_tokens: 1, total_tokens: 5001 },
    });
    accounting.observe({
      choices: [],
      usage: {
        prompt_tokens: estimate,
        completion_tokens: 42,
        total_tokens: estimate + 42,
      },
    });
    accounting.observe({ choices: [], usage: null });

    const result = accounting.finish({
      input: estimate - 2000,
      cacheRead: 1500,
      cacheWrite: 500,
      output: 42,
    });
    expect(result).toEqual({
      kind: "verified",
      estimate,
      raw: estimate,
      reported: estimate,
      shortfall: 0,
      threshold: Math.max(2048, Math.ceil(estimate * 0.3)),
    });

    // Finishing clears state so a second finish cannot reuse prior counts.
    const staleResult = accounting.finish({
      input: estimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(staleResult.kind).toBe("input unverified");
    expect(staleResult.estimate).toBeUndefined();
    expect(staleResult.raw).toBeUndefined();
  });

  it("fails closed on absent stream usage and never repairs from total_tokens", () => {
    const accounting = createAccounting();
    const payload = _buildPayloadForTargetTokens(6000);
    const estimate = accounting.begin(payload);

    accounting.observe({
      choices: [{ delta: { content: "ok" } }],
      usage: null,
    });
    const absent = accounting.finish({
      input: estimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(absent.kind).toBe("input unverified");
    expect(absent.estimate).toBe(estimate);
    expect(absent.raw).toBeUndefined();
    expect(absent.reported).toBe(estimate);

    accounting.begin(payload);
    accounting.observe({
      choices: [],
      usage: { completion_tokens: 10, total_tokens: estimate + 10 },
    });
    const missingPromptTokens = accounting.finish({
      input: estimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(missingPromptTokens.kind).toBe("input unverified");
    expect(missingPromptTokens.raw).toBeUndefined();
  });

  it("fails closed on malformed last frame and contradictory usage sources", () => {
    const accounting = createAccounting();
    const payload = _buildPayloadForTargetTokens(6000);
    const estimate = accounting.begin(payload);

    accounting.observe({
      choices: [],
      usage: { prompt_tokens: estimate },
    });
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: "not-a-number" },
    });
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Non-object last frame also fails closed.
    accounting.begin(payload);
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    accounting.observe(null);
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Choice-level usage without top-level usage is rejected.
    accounting.begin(payload);
    accounting.observe({
      choices: [{ delta: {}, usage: { prompt_tokens: estimate } }],
    });
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Conflicting top-level usage and choice-level usage is rejected.
    accounting.begin(payload);
    accounting.observe({
      choices: [{ delta: {}, usage: { prompt_tokens: estimate - 10 } }],
      usage: { prompt_tokens: estimate },
    });
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Choice-level usage arriving after top-level usage is also rejected.
    accounting.begin(payload);
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    accounting.observe({
      choices: [{ delta: {}, usage: { prompt_tokens: estimate } }],
    });
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Malformed earlier usage frame stays failed closed until resetAttempt.
    accounting.begin(payload);
    accounting.observe({ choices: [], usage: { prompt_tokens: -5 } });
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    expect(
      accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Non-null falsy usage values fail closed rather than being skipped.
    [false, 0, ""].forEach((falsyUsage) => {
      accounting.begin(payload);
      accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
      accounting.observe({ choices: [], usage: falsyUsage });
      expect(
        accounting.finish({ input: estimate, cacheRead: 0, cacheWrite: 0 })
          .kind,
      ).toBe("input unverified");
    });

    // Trailing prompt_tokens: 0 supersedes an earlier count and fails closed.
    accounting.begin(payload);
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    accounting.observe({ choices: [], usage: { prompt_tokens: 0 } });
    const trailingZero = accounting.finish({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(trailingZero.kind).toBe("input unverified");
    expect(Object.is(trailingZero.raw, 0)).toBe(true);
    expect(Object.is(trailingZero.reported, 0)).toBe(true);
  });

  it("resets only raw response state on physical retry and retains estimate", () => {
    const accounting = createAccounting();
    const payload = _buildPayloadForTargetTokens(10000);
    const estimate = accounting.begin(payload);

    // Attempt 1 receives a malformed frame and an old count, then retries.
    accounting.observe({ choices: [], usage: { prompt_tokens: 999 } });
    accounting.observe({ choices: [], usage: { prompt_tokens: "bad" } });
    accounting.resetAttempt();

    // Attempt 2 has no usage: raw must not leak from attempt 1, estimate stays.
    accounting.observe({ choices: [{ delta: { content: "retry" } }] });
    accounting.resetAttempt();

    // Attempt 3 succeeds with reconciled usage.
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    const result = accounting.finish({
      input: estimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(result.kind).toBe("verified");
    expect(result.estimate).toBe(estimate);
    expect(result.reported).toBe(estimate);

    // Verify resetAttempt clears prior raw count when retry emits no usage.
    accounting.begin(payload);
    accounting.observe({ choices: [], usage: { prompt_tokens: estimate } });
    accounting.resetAttempt();
    const retryMissing = accounting.finish({
      input: estimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(retryMissing.kind).toBe("input unverified");
    expect(retryMissing.estimate).toBe(estimate);
    expect(retryMissing.raw).toBeUndefined();
  });

  it("clears state even when finish throws, and supports abort/clear, fresh turns, and compaction", () => {
    const accounting = createAccounting();
    const largePayload = _buildPayloadForTargetTokens(12000);
    const largeEstimate = accounting.begin(largePayload);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: largeEstimate },
    });

    const throwingUsage = {};
    Object.defineProperty(throwingUsage, "input", {
      enumerable: true,
      get: () => {
        throw new Error("getter failure");
      },
    });
    expect(() => {
      accounting.finish(throwingUsage);
    }).toThrow("getter failure");

    // Prior counts must be cleared even after an exception inside finish.
    const afterThrow = accounting.finish({
      input: largeEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(afterThrow.kind).toBe("input unverified");
    expect(afterThrow.estimate).toBeUndefined();
    expect(afterThrow.raw).toBeUndefined();

    // Abort or transport failure clears pending counts without finishing.
    accounting.begin(largePayload);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: largeEstimate },
    });
    accounting.clear();
    const afterAbort = accounting.finish({
      input: largeEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(afterAbort.kind).toBe("input unverified");
    expect(afterAbort.estimate).toBeUndefined();

    // Begin replaces prior counts and still clears state on invalid payload.
    accounting.begin(largePayload);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: largeEstimate },
    });
    expect(() => {
      accounting.begin({ messages: "invalid" });
    }).toThrow(Error);
    expect(
      accounting.finish({ input: largeEstimate, cacheRead: 0, cacheWrite: 0 })
        .estimate,
    ).toBeUndefined();

    // Mutating payload after begin cannot alter the captured numeric estimate.
    const mutablePayload = _buildPayloadForTargetTokens(4000);
    const capturedEstimate = accounting.begin(mutablePayload);
    mutablePayload.messages.push({ role: "user", content: "x".repeat(40000) });
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: capturedEstimate },
    });
    expect(
      accounting.finish({
        input: capturedEstimate,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ).toEqual({
      kind: "verified",
      estimate: capturedEstimate,
      raw: capturedEstimate,
      reported: capturedEstimate,
      shortfall: 0,
      threshold: 2048,
    });

    // Multi-turn growth then post-compaction smaller turn recomputes cleanly.
    const turn1Payload = _buildPayloadForTargetTokens(3000);
    const turn1Estimate = accounting.begin(turn1Payload);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: turn1Estimate },
    });
    expect(
      accounting.finish({ input: turn1Estimate, cacheRead: 0, cacheWrite: 0 })
        .kind,
    ).toBe("verified");

    const turn2Payload = _buildPayloadForTargetTokens(15000);
    const turn2Estimate = accounting.begin(turn2Payload);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: turn2Estimate },
    });
    expect(
      accounting.finish({
        input: turn2Estimate - 3000,
        cacheRead: 3000,
        cacheWrite: 0,
      }).kind,
    ).toBe("verified");

    const compactedPayload = _buildPayloadForTargetTokens(4000);
    const compactedEstimate = accounting.begin(compactedPayload);
    expect(compactedEstimate).toBeLessThan(turn2Estimate);
    accounting.observe({
      choices: [],
      usage: { prompt_tokens: compactedEstimate },
    });
    const compactedResult = accounting.finish({
      input: compactedEstimate,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(compactedResult).toEqual({
      kind: "verified",
      estimate: compactedEstimate,
      raw: compactedEstimate,
      reported: compactedEstimate,
      shortfall: 0,
      threshold: 2048,
    });
  });
});
