import { describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import { createMeter } from "../meter.ts";
import type { Meter } from "../meter.ts";
import {
  buildSyntheticChatRequest,
  observedValue,
} from "./meterTestHelpers.ts";

const TURN1_SSE = Buffer.from(
  'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":25,"prompt_tokens_details":{"cached_tokens":20}}}\n\ndata: [DONE]\n\n',
  "utf8",
);
const TURN2_EARLY_SSE = Buffer.from(
  'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
  "utf8",
);
const TURN2_DRAINED_SSE = Buffer.from(
  'data: {"choices":[],"usage":{"prompt_tokens":150,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":50}}}\n\ndata: [DONE]\n\n',
  "utf8",
);

const TIMEOUT_EXIT = {
  exitCode: null,
  signal: "SIGKILL" as const,
  supervisorTimeout: true,
  nativeTimeout: false,
  stopConfirmed: true,
  drainFailed: false,
};

/** Emits a completed turn 1 HTTP exchange on `meter`. */
function _feedTurnOneHttp(meter: Meter, requestBody: Buffer): void {
  meter.onRequestStart({
    requestOrdinal: 1,
    body: requestBody,
    isInitial: true,
  });
  meter.onRequestBytes({
    requestOrdinal: 1,
    chunk: TURN1_SSE,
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
}

/** Feeds turn 1 pi events (with optional edit tool call) onto `meter`. */
function _feedTurnOnePi(meter: Meter, withEditCall: boolean): void {
  const events: unknown[] = [
    { type: "agent_start" },
    { type: "turn_start" },
    {
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 7001,
        stopReason: "toolUse",
        content: withEditCall
          ? [{ type: "toolCall", id: "call-1", name: "edit", arguments: {} }]
          : [],
        usage: { input: 80, cacheRead: 20, cacheWrite: 0, output: 25 },
      },
    },
  ];
  if (withEditCall) {
    events.push(
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "edit" },
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 8,
      },
    );
  }
  events.forEach((event) => {
    meter.event(JSON.stringify(event));
  });
}

/** Runs a single post-cut drained request with custom pi `message_end`. */
function _runPostCutDrainedCase(options: {
  stopReason: string;
  usage: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
}) {
  const meter = createMeter("bare-pi");
  meter.onRequestStart({
    requestOrdinal: 1,
    body: buildSyntheticChatRequest("Fix CSV parser."),
    isInitial: true,
  });
  meter.onRequestBytes({
    requestOrdinal: 1,
    chunk: TURN2_EARLY_SSE,
    delivered: true,
  });
  meter.event(JSON.stringify({ type: "agent_start" }));
  meter.event(JSON.stringify({ type: "turn_start" }));
  meter.markDeliveryCut();
  meter.event(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 7301,
        stopReason: options.stopReason,
        content: [],
        usage: options.usage,
      },
    }),
  );
  meter.onRequestBytes({
    requestOrdinal: 1,
    chunk: TURN2_DRAINED_SSE,
    delivered: false,
  });
  meter.onRequestEnd({
    requestOrdinal: 1,
    statusCode: 200,
    interrupted: true,
    drained: true,
    drainFailed: false,
    error: false,
  });
  meter.recordProcessExit(TIMEOUT_EXIT);
  return { meter, execution: EXECUTION_SCHEMA.parse(meter.finish()) };
}

describe("Meter post-cut timeout reconciliation and negative guards", () => {
  it("reconciles drained timeout usage with post-cut 0/0 error message_end", () => {
    const req1 = buildSyntheticChatRequest("Fix CSV parser.");
    const meter = createMeter("bare-pi");
    _feedTurnOneHttp(meter, req1);
    _feedTurnOnePi(meter, true);
    meter.event(JSON.stringify({ type: "turn_start" }));
    meter.onRequestStart({ requestOrdinal: 2, body: req1, isInitial: false });
    meter.onRequestBytes({
      requestOrdinal: 2,
      chunk: TURN2_EARLY_SSE,
      delivered: true,
    });
    meter.markDeliveryCut();
    meter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7002,
          stopReason: "error",
          errorMessage: "terminated",
          content: [],
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      }),
    );
    meter.onRequestBytes({
      requestOrdinal: 2,
      chunk: TURN2_DRAINED_SSE,
      delivered: false,
    });
    meter.onRequestEnd({
      requestOrdinal: 2,
      statusCode: 200,
      interrupted: true,
      drained: true,
      drainFailed: false,
      error: false,
    });
    meter.recordProcessExit(TIMEOUT_EXIT);
    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).toBe("complete");
    expect(meter.getFailureReasons()).toEqual([]);
    expect(execution.terminalReason).toBe("supervisor_timeout");
    expect(observedValue(execution.firstPromptTokens)).toBe(100);
    expect(observedValue(execution.inputTokens)).toBe(180);
    expect(observedValue(execution.cacheReadTokens)).toBe(70);
    expect(observedValue(execution.outputTokens)).toBe(65);
    expect(observedValue(execution.requests)).toBe(2);
    expect(observedValue(execution.turns)).toBe(2);
    expect(observedValue(execution.errors)).toBe(1);
  });

  it("reconciles trailing post-cut 0/0 error turn when relay rejects new call", () => {
    const req1 = buildSyntheticChatRequest("Fix CSV parser.");
    const meter = createMeter("bare-pi");
    _feedTurnOneHttp(meter, req1);
    _feedTurnOnePi(meter, false);
    meter.markDeliveryCut();
    meter.event(JSON.stringify({ type: "turn_start" }));
    meter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7102,
          stopReason: "error",
          errorMessage: "503 relay_closed",
          content: [],
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      }),
    );
    meter.recordProcessExit(TIMEOUT_EXIT);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).toBe("complete");
    expect(observedValue(execution.firstPromptTokens)).toBe(100);
    expect(observedValue(execution.outputTokens)).toBe(25);
  });

  it("rejects pre-cut 0/0 errors, non-zero post-cut errors, and non-error 0/0", () => {
    const preCutMeter = createMeter("bare-pi");
    _feedTurnOneHttp(preCutMeter, buildSyntheticChatRequest("Fix CSV parser."));
    preCutMeter.event(JSON.stringify({ type: "agent_start" }));
    preCutMeter.event(JSON.stringify({ type: "turn_start" }));
    preCutMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7201,
          stopReason: "error",
          content: [],
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      }),
    );
    preCutMeter.recordProcessExit({
      exitCode: 1,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    expect(EXECUTION_SCHEMA.parse(preCutMeter.finish()).coverage).toBe(
      "partial",
    );
    expect(preCutMeter.getFailureReasons()).toContain("accounting_incomplete");

    const nonZero = _runPostCutDrainedCase({
      stopReason: "error",
      usage: { input: 99, cacheRead: 0, cacheWrite: 0, output: 5 },
    });
    expect(nonZero.execution.coverage).toBe("partial");
    expect(nonZero.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    const nonError = _runPostCutDrainedCase({
      stopReason: "stop",
      usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    });
    expect(nonError.execution.coverage).toBe("partial");
    expect(nonError.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );
  });
});
