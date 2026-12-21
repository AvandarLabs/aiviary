import { describe, expect, it } from "vitest";
import { createAccounting } from "../inputIntegrity.ts";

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

  it("clears state after finish throws or clear(), isolates payload mutations, and recomputes across turns and compaction", () => {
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
