import { describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import { createMeter } from "../meter.ts";
import type { Meter } from "../meter.ts";
import {
  buildSyntheticChatRequest,
  observedValue,
  recordNormalExit,
} from "./meterTestHelpers.ts";

const SIMPLE_SSE = Buffer.from(
  'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
  "utf8",
);

const TURN1_TOOL_MSG = {
  role: "assistant",
  timestamp: 6001,
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: "reused-id", name: "read", arguments: {} }],
  usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
};

const TURN2_NO_TOOL_MSG = {
  role: "assistant",
  timestamp: 6002,
  stopReason: "stop",
  content: [{ type: "text", text: "done" }],
  usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
};

/** Emits an array of JSON-serialized pi events onto `meter`. */
function _emitEvents(meter: Meter, events: readonly unknown[]): void {
  events.forEach((event) => {
    meter.event(JSON.stringify(event));
  });
}

/** Feeds a two-request meter with turn 1 completing `reused-id`. */
function _createTwoTurnToolMeter(): Meter {
  const req1 = buildSyntheticChatRequest("Turn-scoped tools.");
  const meter = createMeter("bare-pi");
  meter.begin(req1);
  meter.observe(SIMPLE_SSE);
  meter.begin(req1);
  meter.observe(SIMPLE_SSE);
  _emitEvents(meter, [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_end", message: TURN1_TOOL_MSG },
    {
      type: "tool_execution_start",
      toolCallId: "reused-id",
      toolName: "read",
      args: {},
    },
    {
      type: "tool_execution_end",
      toolCallId: "reused-id",
      toolName: "read",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
      durationMs: 5,
    },
    { type: "turn_start" },
  ]);
  return meter;
}

/** Builds pi 1.8.0 pre-block start and readDirRedirect guard events. */
function _buildGuardToolEvents(): unknown[] {
  const assistantMsg = {
    role: "assistant",
    timestamp: 3001,
    stopReason: "stop",
    content: [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "src" } },
      {
        type: "toolCall",
        id: "c2",
        name: "edit",
        arguments: { path: "src/a.js" },
      },
    ],
    usage: { input: 10, cacheRead: 4, cacheWrite: 1, output: 6 },
  };
  return [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_end", message: assistantMsg },
    { type: "tool_execution_start", toolCallId: "c1", toolName: "read" },
    { type: "tool_execution_start", toolCallId: "c2", toolName: "edit" },
    {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "read",
      result: {
        content: [{ type: "text", text: '"src" is a directory.' }],
        details: { readDirRedirect: { path: "/app/src", entries: 2 } },
      },
      isError: false,
      durationMs: 4,
    },
    {
      type: "tool_execution_end",
      toolCallId: "c2",
      toolName: "edit",
      result: { content: [{ type: "text", text: "blocked" }] },
      isError: true,
    },
    { type: "agent_end", messages: [assistantMsg], willRetry: false },
  ];
}

describe("Meter pi event accounting, guard details, and turn scoping", () => {
  it("records pre-block starts as blocked, counts readDirRedirect, and deduplicates buffers", () => {
    const meter = createMeter("magpie-legacy");
    const req1 = buildSyntheticChatRequest("Fix bug.");
    meter.begin(req1);
    meter.onRequestStart({ requestOrdinal: 1, body: req1, isInitial: true });
    const chunk1 = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":6,"prompt_tokens_details":{"prompt_cache_hit_tokens":4,"cache_write_tokens":1}}}\n\ndata: [DONE]\n\n',
      "utf8",
    );
    meter.observe(chunk1);
    meter.onRequestBytes({
      requestOrdinal: 1,
      chunk: chunk1,
      delivered: true,
    });
    meter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });
    _emitEvents(meter, _buildGuardToolEvents());
    recordNormalExit(meter);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(observedValue(execution.requests)).toBe(1);
    expect(observedValue(execution.deliveredBytes)).toBe(chunk1.byteLength);
    expect(observedValue(execution.requestedCalls)).toBe(2);
    expect(observedValue(execution.callStarts)).toBe(1);
    expect(observedValue(execution.editEvents)).toBe(0);
    expect(observedValue(execution.guardEvents)).toBe(2);
    expect(observedValue(execution.inputTokens)).toBe(10);
    expect(observedValue(execution.cacheReadTokens)).toBe(4);
    expect(observedValue(execution.cacheWriteTokens)).toBe(1);
    expect(execution.coverage).toBe("complete");
  });

  it("reports unknown pi counts when no pi events are observed", () => {
    const meter = createMeter("bare-pi");
    meter.begin(buildSyntheticChatRequest());
    meter.observe(SIMPLE_SSE);
    meter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
    });

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.turns).toEqual({
      status: "unknown",
      reason: "unobserved",
    });
    expect(execution.requestedCalls).toEqual({
      status: "unknown",
      reason: "unobserved",
    });
    expect(execution.callStarts).toEqual({
      status: "unknown",
      reason: "unobserved",
    });
    expect(execution.coverage).toBe("partial");
    expect(meter.isComplete()).toBe(false);
  });

  it("never classifies aborted, error, or length stops as normal_stop", () => {
    const stopCases = [
      { stopReason: "aborted", settledAborted: true },
      { stopReason: "error", settledAborted: false },
      { stopReason: "length", settledAborted: false },
      { stopReason: "stop", settledAborted: true },
    ];
    stopCases.forEach((stopCase) => {
      const meter = createMeter("bare-pi");
      meter.begin(buildSyntheticChatRequest());
      meter.observe(SIMPLE_SSE);
      _emitEvents(meter, [
        { type: "agent_start" },
        { type: "turn_start" },
        {
          type: "message_end",
          message: {
            role: "assistant",
            timestamp: 4001,
            stopReason: stopCase.stopReason,
            content: [],
            usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
          },
        },
        { type: "agent_settled", aborted: stopCase.settledAborted },
      ]);
      recordNormalExit(meter);
      expect(EXECUTION_SCHEMA.parse(meter.finish()).terminalReason).not.toBe(
        "normal_stop",
      );
    });
  });

  it("rejects cross-turn unrequested tool executions under reused call IDs", () => {
    const crossMeter = _createTwoTurnToolMeter();
    _emitEvents(crossMeter, [
      { type: "message_end", message: TURN2_NO_TOOL_MSG },
      {
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "read",
      },
      {
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "unrequested" }] },
        isError: false,
        durationMs: 5,
      },
      { type: "agent_end", messages: [TURN1_TOOL_MSG, TURN2_NO_TOOL_MSG] },
    ]);
    recordNormalExit(crossMeter);
    const crossExec = EXECUTION_SCHEMA.parse(crossMeter.finish());
    expect(crossExec.coverage).toBe("partial");
    expect(crossMeter.getFailureReasons()).toContain("accounting_incomplete");
    expect(crossExec.requestedCalls.status).toBe("unknown");
    expect(crossExec.callStarts.status).toBe("unknown");

    const orphanEndMeter = _createTwoTurnToolMeter();
    _emitEvents(orphanEndMeter, [
      { type: "message_end", message: TURN2_NO_TOOL_MSG },
      {
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "blocked" }] },
        isError: true,
      },
      { type: "agent_end", messages: [TURN1_TOOL_MSG, TURN2_NO_TOOL_MSG] },
    ]);
    recordNormalExit(orphanEndMeter);
    const orphanExec = EXECUTION_SCHEMA.parse(orphanEndMeter.finish());
    expect(orphanExec.coverage).toBe("partial");
    expect(orphanExec.callFailures.status).toBe("unknown");
  });

  it("allows legitimate tool call ID reuse across turns when each turn requests it", () => {
    const meter = _createTwoTurnToolMeter();
    const turn2ReuseMsg = {
      role: "assistant",
      timestamp: 6003,
      stopReason: "stop",
      content: [
        { type: "toolCall", id: "reused-id", name: "edit", arguments: {} },
      ],
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
    };
    _emitEvents(meter, [
      { type: "message_end", message: turn2ReuseMsg },
      {
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "edit",
      },
      {
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok2" }] },
        isError: false,
        durationMs: 6,
      },
      { type: "agent_end", messages: [TURN1_TOOL_MSG, turn2ReuseMsg] },
    ]);
    recordNormalExit(meter);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).toBe("complete");
    expect(observedValue(execution.requestedCalls)).toBe(2);
    expect(observedValue(execution.callStarts)).toBe(2);
    expect(observedValue(execution.editEvents)).toBe(1);
    expect(observedValue(execution.callFailures)).toBe(0);
  });
});
