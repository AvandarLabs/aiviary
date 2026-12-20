import { describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import { createMeter } from "../meter.ts";
import {
  buildSyntheticChatRequest,
  observedValue,
  recordNormalExit,
} from "./meterTestHelpers.ts";

/** Runs a drained supervisor-timeout stream with the given raw SSE text. */
function _runDrainedTimeoutStream(sseText: string) {
  const req1 = buildSyntheticChatRequest("Fix CSV parser.");
  const meter = createMeter("bare-pi");
  meter.onRequestStart({ requestOrdinal: 1, body: req1, isInitial: true });
  meter.event(JSON.stringify({ type: "agent_start" }));
  meter.event(JSON.stringify({ type: "turn_start" }));
  meter.markDeliveryCut();
  meter.event(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 7501,
        stopReason: "error",
        errorMessage: "Premature close",
        content: [],
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }),
  );
  meter.onRequestBytes({
    requestOrdinal: 1,
    chunk: Buffer.from(sseText, "utf8"),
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
  meter.recordProcessExit({
    exitCode: null,
    signal: "SIGKILL",
    supervisorTimeout: true,
    nativeTimeout: false,
    stopConfirmed: true,
    drainFailed: false,
  });
  return { meter, execution: EXECUTION_SCHEMA.parse(meter.finish()) };
}

describe("Meter stream fault, truncation, and in-band error handling", () => {
  it("marks failed streams with interim usage as transport_error and unknown", () => {
    const meter = createMeter("bare-pi");
    const req1 = buildSyntheticChatRequest("Solve task.");
    meter.onRequestStart({ requestOrdinal: 1, body: req1, isInitial: true });
    const interimChunk = Buffer.from(
      [
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
      ].join(""),
      "utf8",
    );
    meter.onRequestBytes({
      requestOrdinal: 1,
      chunk: interimChunk,
      delivered: true,
    });
    meter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: true,
    });
    meter.event(JSON.stringify({ type: "session", id: "sess-err-1" }));
    meter.recordProcessExit({
      exitCode: 1,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).not.toBe("complete");
    expect(execution.terminalReason).toBe("transport_error");
    expect(execution.outputTokens.status).toBe("unknown");
    expect(execution.firstPromptTokens.status).toBe("unknown");
    expect(execution.inputTokens.status).toBe("unknown");
    expect(execution.turns.status).toBe("unknown");
    expect(execution.requestedCalls.status).toBe("unknown");
    expect(execution.callStarts.status).toBe("unknown");
    expect(meter.getFailureReasons()).toContain("transport_failed");
    expect(meter.getFailureReasons()).toContain("accounting_incomplete");
  });

  const TRUNCATED_PI_EVENTS = [
    { type: "agent_start" },
    { type: "turn_start" },
    {
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 5001,
        stopReason: "stop",
        content: [],
        usage: { input: 12, cacheRead: 0, cacheWrite: 0, output: 2 },
      },
    },
    { type: "agent_end", messages: [{ role: "assistant" }], willRetry: false },
  ];

  it("rejects truncated final SSE frames after interim usage as stream_dropped", () => {
    const meter = createMeter("bare-pi");
    meter.onRequestStart({
      requestOrdinal: 1,
      body: buildSyntheticChatRequest("Solve task."),
      isInitial: true,
    });
    const truncChunk = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_to',
      "utf8",
    );
    meter.onRequestBytes({
      requestOrdinal: 1,
      chunk: truncChunk,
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
    TRUNCATED_PI_EVENTS.forEach((event) => {
      meter.event(JSON.stringify(event));
    });
    recordNormalExit(meter);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    expect(execution.coverage).not.toBe("complete");
    expect(execution.outputTokens).toEqual({
      status: "unknown",
      reason: "stream_dropped",
    });
    expect(execution.firstPromptTokens).toEqual({
      status: "unknown",
      reason: "stream_dropped",
    });
    expect(meter.getFailureReasons()).toContain("accounting_incomplete");
  });

  it("invalidates interim usage followed by generated text or tool calls", () => {
    const interimTextSse = [
      'data: {"choices":[{"index":0,"delta":{"content":"hel"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"lo more text"}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const interimText = _runDrainedTimeoutStream(interimTextSse);
    expect(interimText.execution.coverage).not.toBe("complete");
    expect(interimText.execution.outputTokens.status).toBe("unknown");
    expect(interimText.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    const interimToolSse = [
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"step 1"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const interimTool = _runDrainedTimeoutStream(interimToolSse);
    expect(interimTool.execution.coverage).not.toBe("complete");
    expect(interimTool.execution.outputTokens.status).toBe("unknown");
  });

  it("rejects in-band provider errors and accepts genuine terminal usage", () => {
    const inBandErrorSse = [
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"error":{"message":"upstream inference crashed","type":"server_error"}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const inBandError = _runDrainedTimeoutStream(inBandErrorSse);
    expect(inBandError.execution.coverage).not.toBe("complete");
    expect(inBandError.execution.outputTokens.status).toBe("unknown");
    expect(inBandError.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    const sseEventError = [
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'event: error\ndata: {"message":"stream aborted"}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const eventErr = _runDrainedTimeoutStream(sseEventError);
    expect(eventErr.execution.coverage).not.toBe("complete");
    expect(eventErr.execution.outputTokens.status).toBe("unknown");

    const validTerminalSse = [
      'data: {"choices":[{"index":0,"delta":{"content":"hel"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"lo world"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const validRes = _runDrainedTimeoutStream(validTerminalSse);
    expect(validRes.execution.coverage).toBe("complete");
    expect(observedValue(validRes.execution.outputTokens)).toBe(12);
    expect(validRes.meter.getFailureReasons()).toEqual([]);
  });
});
