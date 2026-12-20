import { describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import { createMeter } from "../meter.ts";
import type { Meter } from "../meter.ts";
import {
  buildCompactionRequest,
  buildSyntheticChatRequest,
  observedValue,
  recordNormalExit,
} from "./meterTestHelpers.ts";

/** Feeds the split UTF-8 SSE stream for the deduplication accounting test. */
function _feedSplitUtf8Sse(meter: Meter): void {
  const sse1 = Buffer.from(
    [
      'data: {"choices":[{"delta":{"content":"Check ✓ ok"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":3,"cache_creation_input_tokens":2},"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":3,"cache_creation_input_tokens":2},"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
      "data: [DONE]\n\n",
    ].join(""),
    "utf8",
  );
  const checkByteIdx = sse1.indexOf(0xe2);
  expect(checkByteIdx).toBeGreaterThan(0);
  meter.observe(sse1.subarray(0, checkByteIdx + 1));
  meter.observe(sse1.subarray(checkByteIdx + 1, checkByteIdx + 2));
  meter.observe(sse1.subarray(checkByteIdx + 2));
}

const TURN1_ASSISTANT_MSG = {
  role: "assistant",
  timestamp: 1001,
  stopReason: "stop",
  content: [
    { type: "toolCall", id: "call-1", name: "edit", arguments: {} },
    { type: "toolCall", id: "call-2", name: "bash", arguments: {} },
  ],
  usage: {
    input: 7,
    cacheRead: 3,
    cacheWrite: 2,
    output: 5,
    reasoning: 2,
    totalTokens: 17,
  },
};

const TURN1_EVENTS = [
  { type: "agent_start" },
  { type: "turn_start" },
  {
    type: "message_update",
    message: {
      ...TURN1_ASSISTANT_MSG,
      stopReason: "pending",
      content: [TURN1_ASSISTANT_MSG.content[0]],
      usage: { input: 7, cacheRead: 3, cacheWrite: 2, output: 2 },
    },
    assistantMessageEvent: { type: "text_delta", delta: "Check" },
  },
  { type: "message_end", message: TURN1_ASSISTANT_MSG },
  { type: "message_end", message: TURN1_ASSISTANT_MSG },
  {
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName: "edit",
    args: { path: "src/a.js" },
  },
  {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "edit",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
    durationMs: 12,
  },
  {
    type: "tool_execution_end",
    toolCallId: "call-2",
    toolName: "bash",
    result: {
      content: [
        { type: "text", text: "loop-abort: blocked repeated tool call" },
      ],
    },
    isError: true,
  },
  { type: "turn_end", message: TURN1_ASSISTANT_MSG, toolResults: [] },
];

/** Feeds turn 1 pi events with duplicate message_end and 1 blocked call. */
function _feedTurnOneEvents(meter: Meter): void {
  TURN1_EVENTS.forEach((event) => {
    meter.event(JSON.stringify(event));
  });
}

/** Feeds compaction start, upstream compaction SSE, and agent_end. */
function _feedCompactionEvents(meter: Meter): void {
  meter.event(
    JSON.stringify({ type: "compaction_start", reason: "threshold" }),
  );
  meter.begin(buildCompactionRequest());
  meter.observe(
    Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":4,"completion_tokens_details":{"reasoning_tokens":1}}}\n\ndata: [DONE]\n\n',
      "utf8",
    ),
  );
  meter.event(
    JSON.stringify({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "compacted" },
      aborted: false,
      willRetry: false,
    }),
  );
  meter.event(
    JSON.stringify({
      type: "agent_end",
      messages: [TURN1_ASSISTANT_MSG],
      willRetry: false,
    }),
  );
}

describe("Meter core accounting and completeness flags", () => {
  it("counts each final usage and requested block once across compaction", () => {
    const sentinelPrompt = "SECRET_TASK_BODY_NEVER_RETAINED_98765";
    const meter = createMeter("magpie-legacy");
    meter.begin(buildSyntheticChatRequest(sentinelPrompt));
    _feedSplitUtf8Sse(meter);
    _feedTurnOneEvents(meter);
    _feedCompactionEvents(meter);
    recordNormalExit(meter);

    const initial = meter.initial();
    expect(initial.taskBytes).toBe(Buffer.byteLength(sentinelPrompt, "utf8"));
    expect(JSON.stringify(initial)).not.toContain(sentinelPrompt);
    expect(
      initial.toolFingerprints.map((tool) => {
        return tool.name;
      }),
    ).toEqual(["read"]);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(observedValue(execution.firstPromptTokens)).toBe(12);
    expect(observedValue(execution.outputTokens)).toBe(9);
    expect([
      observedValue(execution.requestedCalls),
      observedValue(execution.callStarts),
    ]).toEqual([2, 1]);
    expect(observedValue(execution.inputTokens)).toBe(27);
    expect(observedValue(execution.cacheReadTokens)).toBe(3);
    expect(observedValue(execution.cacheWriteTokens)).toBe(2);
    expect(observedValue(execution.requests)).toBe(2);
    expect(observedValue(execution.turns)).toBe(1);
    expect(observedValue(execution.callFailures)).toBe(1);
    expect(observedValue(execution.editEvents)).toBe(1);
    expect(observedValue(execution.guardEvents)).toBe(1);
    expect(observedValue(execution.compactionEvents)).toBe(1);
    expect(execution.counterSource).toBe("relay_and_pi");
    expect(execution.coverage).toBe("complete");
    expect(execution.terminalReason).toBe("normal_stop");
    expect(meter.isComplete()).toBe(true);
  });

  it("flags conflicting relay and pi token counters as incomplete", () => {
    const meter = createMeter("bare-pi");
    meter.begin(buildSyntheticChatRequest());
    meter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    meter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 2001,
          stopReason: "stop",
          content: [],
          usage: { input: 99, cacheRead: 0, cacheWrite: 0, output: 5 },
        },
      }),
    );
    meter.event(
      JSON.stringify({ type: "agent_end", messages: [{}], willRetry: false }),
    );
    recordNormalExit(meter);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).toBe("partial");
    expect(meter.isComplete()).toBe(false);
    expect(meter.getFailureReasons()).toContain("accounting_incomplete");
  });

  it("flags corrupted JSONL lines and orphan tool starts as incomplete", () => {
    const meter = createMeter("bare-pi");
    meter.begin(buildSyntheticChatRequest());
    meter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    meter.event("{corrupted-json-line");
    meter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "orphan-call",
        toolName: "read",
        args: {},
      }),
    );
    recordNormalExit(meter);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).toBe("partial");
    expect(meter.isComplete()).toBe(false);
  });

  it("reports provider_omitted and stop_unconfirmed without estimating", () => {
    const missingUsageMeter = createMeter("bare-pi");
    missingUsageMeter.begin(buildSyntheticChatRequest());
    missingUsageMeter.observe(
      Buffer.from(
        'data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n',
        "utf8",
      ),
    );
    missingUsageMeter.recordProcessExit({
      exitCode: 1,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const missingExec = EXECUTION_SCHEMA.parse(missingUsageMeter.finish());
    expect(missingExec.outputTokens).toEqual({
      status: "unknown",
      reason: "provider_omitted",
    });
    expect(missingExec.coverage).toBe("partial");
    expect(missingUsageMeter.isComplete()).toBe(false);

    const unconfirmedMeter = createMeter("bare-pi");
    unconfirmedMeter.begin(buildSyntheticChatRequest());
    unconfirmedMeter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    unconfirmedMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: false,
    });
    const unconfirmedExec = EXECUTION_SCHEMA.parse(unconfirmedMeter.finish());
    expect(unconfirmedExec.coverage).toBe("partial");
    expect(unconfirmedMeter.isComplete()).toBe(false);
    expect(unconfirmedMeter.getFailureReasons()).toContain("stop_unconfirmed");
  });
});
