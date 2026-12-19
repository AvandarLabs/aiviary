import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../barePi/barePi.ts";
import { EXECUTION_SCHEMA } from "../evidence/schemas.ts";
import { probeLaunch } from "../launchProbe/launchProbe.ts";
import { startRelay } from "../relay/relay.ts";
import { createMeter, measureInitial } from "./meter.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

/** Builds a minimal valid first chat request matching the wire schema. */
function _buildSyntheticChatRequest(taskText = "Reply with OK."): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 32768,
      messages: [
        {
          role: "system",
          content: [
            "You are a coding assistant.",
            "<tools>\nread, bash, edit, write\n</tools>",
            "<rules>\nStay focused.\n</rules>",
            "<docs>\n- Main documentation: /run/m2/home/launch/package/README.md\n</docs>",
            "<cwd>\n/app\n</cwd>",
          ].join("\n\n"),
        },
        { role: "user", content: taskText },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    }),
    "utf8",
  );
}

/** Builds a compaction follow-up request payload without tools. */
function _buildCompactionRequest(): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 4096,
      messages: [{ role: "user", content: "Compact prior conversation." }],
    }),
    "utf8",
  );
}

/** Extracts an observed integer value or throws if unknown. */
function _observedValue(
  field: { status: "observed"; value: number } | { status: "unknown" },
): number {
  expect(field.status).toBe("observed");
  return field.status === "observed" ? field.value : -1;
}

describe("stream and pi event reconciliation meter", () => {
  let probeRoot = "";
  let realBareRequestBytes = Buffer.alloc(0);

  beforeAll(async () => {
    probeRoot = await realpath(await mkdtemp(join(tmpdir(), "magpie-meter-")));
    const cwd = join(probeRoot, "app");
    const home = join(probeRoot, "bare-home");
    await mkdir(cwd, { recursive: true });
    const baseEnv = buildSterileArmEnv({ arm: "bare-pi", home });
    const env = { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] };
    const probe = await probeLaunch({
      entry: join(REPO_ROOT, "scripts", "magpie-eval", "barePi", "main.ts"),
      args: [],
      cwd,
      env,
      input: "Reply with OK.",
      birdHome: home,
      home,
      fakeOllama: true,
    });
    expect(probe.exitCode, `bare-pi probe stderr: ${probe.stderr}`).toBe(0);
    const chat = probe.requests.find((req) => {
      return req.method === "POST" && req.url === "/v1/chat/completions";
    });
    expect(chat).toBeDefined();
    const packageDir = probe.childEnv["PI_PACKAGE_DIR"] ?? "";
    const cloned = structuredClone(chat?.body) as Record<string, unknown>;
    const messages = cloned["messages"] as Array<{
      role: string;
      content: unknown;
    }>;
    if (messages[0] !== undefined && typeof messages[0].content === "string") {
      messages[0].content = messages[0].content
        .replaceAll(packageDir, CANONICAL_PACKAGE_DIR)
        .replaceAll(cwd, EVAL_CWD);
    }
    realBareRequestBytes = Buffer.from(JSON.stringify(cloned), "utf8");
  }, 30_000);

  afterAll(async () => {
    if (probeRoot !== "") {
      await rm(probeRoot, { recursive: true, force: true });
    }
  });

  it("counts each final usage and requested block once", () => {
    const sentinelPrompt = "SECRET_TASK_BODY_NEVER_RETAINED_98765";
    const req1 = _buildSyntheticChatRequest(sentinelPrompt);
    const meter = createMeter("magpie-legacy");

    meter.begin(req1);

    // Split a 3-byte UTF-8 character ('✓' = 0xE2 0x9C 0x93) across chunks.
    const sse1 = Buffer.from(
      [
        'data: {"choices":[{"delta":{"content":"Check ✓ ok"}}]}\n\n',
        // Interim snapshot that must NOT be summed with final usage.
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
        // Final usage with reasoning tokens already included in completion_tokens=5.
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":3,"cache_creation_input_tokens":2},"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
        // Duplicate replay of final frame must not double count.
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

    // Pi events: turn 1 with streaming update deltas, 2 requested calls (1 blocked), duplicate message_end replay.
    meter.event(JSON.stringify({ type: "agent_start" }));
    meter.event(JSON.stringify({ type: "turn_start" }));
    meter.event(
      JSON.stringify({
        type: "message_update",
        message: {
          role: "assistant",
          timestamp: 1001,
          stopReason: "pending",
          content: [
            { type: "toolCall", id: "call-1", name: "edit", arguments: {} },
          ],
          usage: {
            input: 7,
            cacheRead: 3,
            cacheWrite: 2,
            output: 2,
            totalTokens: 14,
          },
        },
        assistantMessageEvent: { type: "text_delta", delta: "Check" },
      }),
    );
    const assistantMsg = {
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
    meter.event(JSON.stringify({ type: "message_end", message: assistantMsg }));
    // Duplicate replay of the exact same message_end must be ignored.
    meter.event(JSON.stringify({ type: "message_end", message: assistantMsg }));

    // Only call-1 actually executes; call-2 is blocked by the loop guard.
    meter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "edit",
        args: { path: "src/a.js" },
      }),
    );
    meter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 12,
      }),
    );
    meter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call-2",
        toolName: "bash",
        result: {
          content: [
            { type: "text", text: "loop-abort: blocked repeated tool call" },
          ],
        },
        isError: true,
      }),
    );
    meter.event(
      JSON.stringify({
        type: "turn_end",
        message: assistantMsg,
        toolResults: [],
      }),
    );

    // Compaction request: upstream generates 4 output tokens (including reasoning) with no assistant message_end.
    meter.event(
      JSON.stringify({ type: "compaction_start", reason: "threshold" }),
    );
    meter.begin(_buildCompactionRequest());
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
        messages: [assistantMsg],
        willRetry: false,
      }),
    );
    meter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });

    const initial = meter.initial();
    expect(initial.taskBytes).toBe(Buffer.byteLength(sentinelPrompt, "utf8"));
    expect(JSON.stringify(initial)).not.toContain(sentinelPrompt);
    expect(
      initial.toolFingerprints.map((t) => {
        return t.name;
      }),
    ).toEqual(["read"]);

    const execution = EXECUTION_SCHEMA.parse(meter.finish());
    const firstPrompt = _observedValue(execution.firstPromptTokens);
    const output = _observedValue(execution.outputTokens);
    const calls = _observedValue(execution.requestedCalls);
    const starts = _observedValue(execution.callStarts);

    expect(firstPrompt).toBe(12);
    expect(output).toBe(9);
    expect([calls, starts]).toEqual([2, 1]);
    expect(_observedValue(execution.inputTokens)).toBe(27);
    expect(_observedValue(execution.cacheReadTokens)).toBe(3);
    expect(_observedValue(execution.cacheWriteTokens)).toBe(2);
    expect(_observedValue(execution.requests)).toBe(2);
    expect(_observedValue(execution.turns)).toBe(1);
    expect(_observedValue(execution.callFailures)).toBe(1);
    expect(_observedValue(execution.editEvents)).toBe(1);
    expect(_observedValue(execution.guardEvents)).toBe(1);
    expect(_observedValue(execution.compactionEvents)).toBe(1);
    expect(execution.counterSource).toBe("relay_and_pi");
    expect(execution.coverage).toBe("complete");
    expect(execution.terminalReason).toBe("normal_stop");
    expect(meter.isComplete()).toBe(true);
  });

  it("flags conflicting counters, lost events, and incomplete terminal records", () => {
    // 1. Conflicting counters between relay and pi.
    const conflictMeter = createMeter("bare-pi");
    conflictMeter.begin(_buildSyntheticChatRequest());
    conflictMeter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    conflictMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 2001,
          stopReason: "stop",
          content: [],
          usage: {
            input: 99,
            cacheRead: 0,
            cacheWrite: 0,
            output: 5,
            totalTokens: 104,
          },
        },
      }),
    );
    conflictMeter.event(
      JSON.stringify({ type: "agent_end", messages: [{}], willRetry: false }),
    );
    conflictMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const conflictExec = EXECUTION_SCHEMA.parse(conflictMeter.finish());
    expect(conflictExec.coverage).toBe("partial");
    expect(conflictMeter.isComplete()).toBe(false);
    expect(conflictMeter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    // 2. Lost event (malformed JSONL + tool_execution_start without matching request).
    const lostMeter = createMeter("bare-pi");
    lostMeter.begin(_buildSyntheticChatRequest());
    lostMeter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    lostMeter.event("{corrupted-json-line");
    lostMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "orphan-call",
        toolName: "read",
        args: {},
      }),
    );
    lostMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const lostExec = EXECUTION_SCHEMA.parse(lostMeter.finish());
    expect(lostExec.coverage).toBe("partial");
    expect(lostMeter.isComplete()).toBe(false);

    // 3. Missing final usage must NEVER estimate tokens from delivered bytes.
    const missingUsageMeter = createMeter("bare-pi");
    missingUsageMeter.begin(_buildSyntheticChatRequest());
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

    // 4. Incomplete terminal record (unconfirmed stop).
    const unconfirmedMeter = createMeter("bare-pi");
    unconfirmedMeter.begin(_buildSyntheticChatRequest());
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

  it("captures late final usage during relay drain while freezing deliveredBytes at cutDelivery", async () => {
    let releaseTail: (() => void) | undefined;
    let firstChunkSent: (() => void) | undefined;
    const firstChunkPromise = new Promise<void>((resolvePromise) => {
      firstChunkSent = resolvePromise;
    });
    const earlyChunk = 'data: {"choices":[{"delta":{"content":"early"}}]}\n\n';
    const lateChunk =
      'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":44,"completion_tokens":17}}\n\ndata: [DONE]\n\n';

    const upstream: Server = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => {
          chunks.push(c);
        });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(earlyChunk);
          firstChunkSent?.();
          void new Promise<void>((resolvePromise) => {
            releaseTail = resolvePromise;
          }).then(() => {
            res.write(lateChunk);
            res.end();
          });
        });
      },
    );
    await new Promise<void>((resolvePromise) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }

    const meter = createMeter("bare-pi");
    const relay = await startRelay({
      upstream: new URL(`http://127.0.0.1:${addr.port}`),
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestStart: (event) => {
        meter.onRequestStart(event);
      },
      onRequestBytes: (event) => {
        meter.onRequestBytes(event);
      },
      onRequestEnd: (event) => {
        meter.onRequestEnd(event);
      },
    });

    try {
      // Real pi always emits agent_start + turn_start before its first HTTP request.
      meter.event(JSON.stringify({ type: "agent_start" }));
      meter.event(JSON.stringify({ type: "turn_start" }));
      const clientPromise = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: realBareRequestBytes,
      })
        .then((r) => {
          return r.text();
        })
        .catch(() => {
          return "";
        });

      await firstChunkPromise;
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 40);
      });
      relay.cutDelivery();
      await clientPromise;
      releaseTail?.();
      await relay.drain();

      meter.recordProcessExit({
        exitCode: null,
        signal: "SIGKILL",
        supervisorTimeout: true,
        nativeTimeout: false,
        stopConfirmed: true,
      });

      const execution = EXECUTION_SCHEMA.parse(meter.finish());
      expect(_observedValue(execution.deliveredBytes)).toBe(
        Buffer.byteLength(earlyChunk, "utf8"),
      );
      expect(_observedValue(execution.firstPromptTokens)).toBe(44);
      expect(_observedValue(execution.outputTokens)).toBe(17);
      expect(_observedValue(execution.interruptedRequests)).toBe(1);
      expect(_observedValue(execution.drainedRequests)).toBe(1);
      expect(execution.supervisorTimeout).toBe(true);
      expect(execution.terminalReason).toBe("supervisor_timeout");
      expect(execution.coverage).toBe("complete");
      expect(meter.isComplete()).toBe(true);

      const initial = measureInitial(realBareRequestBytes, { arm: "bare-pi" });
      expect(
        initial.toolFingerprints.map((t) => {
          return t.name;
        }),
      ).toEqual(["read", "bash", "edit", "write"]);
      expect(initial.taskBytes).toBe(
        Buffer.byteLength("Reply with OK.", "utf8"),
      );
    } finally {
      releaseTail?.();
      await relay.close();
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  });

  it("handles pi 1.8.0 pre-block tool_execution_start, readDirRedirect details, unobserved pi streams, and non-normal stops", () => {
    const guardMeter = createMeter("magpie-legacy");
    const req1 = _buildSyntheticChatRequest("Fix bug.");
    // Verify wiring BOTH begin/observe and onRequestStart/onRequestBytes with same buffers does NOT double count.
    guardMeter.begin(req1);
    guardMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    const chunk1 = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":6,"prompt_tokens_details":{"prompt_cache_hit_tokens":4,"cache_write_tokens":1}}}\n\ndata: [DONE]\n\n',
      "utf8",
    );
    guardMeter.observe(chunk1);
    guardMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: chunk1,
      delivered: true,
    });
    guardMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });

    guardMeter.event(JSON.stringify({ type: "agent_start" }));
    guardMeter.event(JSON.stringify({ type: "turn_start" }));
    const assistantMsg = {
      role: "assistant",
      timestamp: 3001,
      stopReason: "stop",
      content: [
        {
          type: "toolCall",
          id: "c1",
          name: "read",
          arguments: { path: "src" },
        },
        {
          type: "toolCall",
          id: "c2",
          name: "edit",
          arguments: { path: "src/a.js" },
        },
      ],
      usage: {
        input: 10,
        cacheRead: 4,
        cacheWrite: 1,
        output: 6,
        totalTokens: 21,
      },
    };
    guardMeter.event(
      JSON.stringify({ type: "message_end", message: assistantMsg }),
    );
    // Both c1 and c2 emit tool_execution_start BEFORE beforeToolCall in pi 1.8.0.
    guardMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "read",
        args: {},
      }),
    );
    guardMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "c2",
        toolName: "edit",
        args: {},
      }),
    );
    // c1 executes and triggers read-dir-redirect via details.readDirRedirect (isError: false).
    guardMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "read",
        result: {
          content: [
            { type: "text", text: '"src" is a directory, not a file.' },
          ],
          details: {
            readDirRedirect: { path: "/app/src", entries: 2, total: 2 },
          },
        },
        isError: false,
        durationMs: 4,
      }),
    );
    // c2 is blocked before execution: durationMs is omitted, so remove from callStarts and editEvents.
    guardMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "c2",
        toolName: "edit",
        result: { content: [{ type: "text", text: "blocked" }] },
        isError: true,
      }),
    );
    guardMeter.event(
      JSON.stringify({
        type: "agent_end",
        messages: [assistantMsg],
        willRetry: false,
      }),
    );
    guardMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const guardExec = EXECUTION_SCHEMA.parse(guardMeter.finish());
    expect(_observedValue(guardExec.requests)).toBe(1);
    expect(_observedValue(guardExec.deliveredBytes)).toBe(chunk1.byteLength);
    expect(_observedValue(guardExec.requestedCalls)).toBe(2);
    expect(_observedValue(guardExec.callStarts)).toBe(1);
    expect(_observedValue(guardExec.editEvents)).toBe(0);
    expect(_observedValue(guardExec.guardEvents)).toBe(2);
    expect(_observedValue(guardExec.inputTokens)).toBe(10);
    expect(_observedValue(guardExec.cacheReadTokens)).toBe(4);
    expect(_observedValue(guardExec.cacheWriteTokens)).toBe(1);
    expect(guardExec.coverage).toBe("complete");

    // 2. Unobserved pi stream (sawPiEvents === false) reports pi counters unknown and NEVER complete.
    const noPiMeter = createMeter("bare-pi");
    noPiMeter.begin(_buildSyntheticChatRequest());
    noPiMeter.observe(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
        "utf8",
      ),
    );
    noPiMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const noPiExec = EXECUTION_SCHEMA.parse(noPiMeter.finish());
    expect(noPiExec.turns).toEqual({ status: "unknown", reason: "unobserved" });
    expect(noPiExec.requestedCalls).toEqual({
      status: "unknown",
      reason: "unobserved",
    });
    expect(noPiExec.callStarts).toEqual({
      status: "unknown",
      reason: "unobserved",
    });
    expect(noPiExec.coverage).toBe("partial");
    expect(noPiMeter.isComplete()).toBe(false);

    // 3. Non-normal stops (aborted, agent_settled.aborted, error, length) must NEVER become normal_stop.
    const cases = [
      { stopReason: "aborted", settledAborted: true },
      { stopReason: "error", settledAborted: false },
      { stopReason: "length", settledAborted: false },
      { stopReason: "stop", settledAborted: true },
    ];
    cases.forEach((stopCase) => {
      const meter = createMeter("bare-pi");
      meter.begin(_buildSyntheticChatRequest());
      meter.observe(
        Buffer.from(
          'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
          "utf8",
        ),
      );
      meter.event(JSON.stringify({ type: "agent_start" }));
      meter.event(JSON.stringify({ type: "turn_start" }));
      meter.event(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            timestamp: 4001,
            stopReason: stopCase.stopReason,
            content: [],
            usage: {
              input: 10,
              cacheRead: 0,
              cacheWrite: 0,
              output: 3,
              totalTokens: 13,
            },
          },
        }),
      );
      meter.event(
        JSON.stringify({
          type: "agent_settled",
          aborted: stopCase.settledAborted,
        }),
      );
      meter.recordProcessExit({
        exitCode: 0,
        signal: null,
        supervisorTimeout: false,
        nativeTimeout: false,
        stopConfirmed: true,
      });
      const res = EXECUTION_SCHEMA.parse(meter.finish());
      expect(res.terminalReason).not.toBe("normal_stop");
    });
  });

  it("rejects failed streams with interim usage and truncated final frames as incomplete with unknown counters (I11)", () => {
    // 1. Interim usage frame + relay end error: true + single session event + exit 1.
    const errMeter = createMeter("bare-pi");
    const req1 = _buildSyntheticChatRequest("Solve task.");
    errMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    const interimChunk = Buffer.from(
      [
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
      ].join(""),
      "utf8",
    );
    errMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: interimChunk,
      delivered: true,
    });
    errMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: true,
    });
    errMeter.event(JSON.stringify({ type: "session", id: "sess-err-1" }));
    errMeter.recordProcessExit({
      exitCode: 1,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });

    const errExec = EXECUTION_SCHEMA.parse(errMeter.finish());
    expect(errExec.coverage).not.toBe("complete");
    expect(errMeter.isComplete()).toBe(false);
    expect(errExec.terminalReason).toBe("transport_error");
    expect(errExec.outputTokens.status).toBe("unknown");
    expect(errExec.firstPromptTokens.status).toBe("unknown");
    expect(errExec.inputTokens.status).toBe("unknown");
    expect(errExec.turns.status).toBe("unknown");
    expect(errExec.requestedCalls.status).toBe("unknown");
    expect(errExec.callStarts.status).toBe("unknown");
    expect(errMeter.getFailureReasons()).toContain("transport_failed");
    expect(errMeter.getFailureReasons()).toContain("accounting_incomplete");

    // 2. Truncated final SSE frame after an interim usage snapshot must NOT score as complete.
    const truncMeter = createMeter("bare-pi");
    truncMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    const truncChunk = Buffer.from(
      [
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_to',
      ].join(""),
      "utf8",
    );
    truncMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: truncChunk,
      delivered: true,
    });
    truncMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });
    truncMeter.event(JSON.stringify({ type: "agent_start" }));
    truncMeter.event(JSON.stringify({ type: "turn_start" }));
    truncMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 5001,
          stopReason: "stop",
          content: [],
          usage: {
            input: 12,
            cacheRead: 0,
            cacheWrite: 0,
            output: 2,
            totalTokens: 14,
          },
        },
      }),
    );
    truncMeter.event(
      JSON.stringify({
        type: "agent_end",
        messages: [{ role: "assistant" }],
        willRetry: false,
      }),
    );
    truncMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });

    const truncExec = EXECUTION_SCHEMA.parse(truncMeter.finish());
    expect(truncExec.coverage).not.toBe("complete");
    expect(truncMeter.isComplete()).toBe(false);
    expect(truncExec.outputTokens).toEqual({
      status: "unknown",
      reason: "stream_dropped",
    });
    expect(truncExec.firstPromptTokens).toEqual({
      status: "unknown",
      reason: "stream_dropped",
    });
    expect(truncMeter.getFailureReasons()).toContain("accounting_incomplete");
  });

  it("enforces turn-scoped tool-call reconciliation while allowing legitimate ID reuse across turns (I12)", () => {
    const req1 = _buildSyntheticChatRequest("Turn-scoped tools.");
    const sseFrame = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
      "utf8",
    );

    // 1. Cross-turn unrequested execution under a reused call ID from turn 1 MUST fail completeness.
    const crossTurnMeter = createMeter("bare-pi");
    crossTurnMeter.begin(req1);
    crossTurnMeter.observe(sseFrame);
    crossTurnMeter.begin(req1);
    crossTurnMeter.observe(sseFrame);
    crossTurnMeter.event(JSON.stringify({ type: "agent_start" }));
    crossTurnMeter.event(JSON.stringify({ type: "turn_start" }));
    const turn1Msg = {
      role: "assistant",
      timestamp: 6001,
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "reused-id", name: "read", arguments: {} },
      ],
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
    };
    crossTurnMeter.event(
      JSON.stringify({ type: "message_end", message: turn1Msg }),
    );
    crossTurnMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "read",
        args: {},
      }),
    );
    crossTurnMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 5,
      }),
    );
    // Turn 2 requests NO tool calls, yet emits an unrequested execution with turn 1's ID.
    crossTurnMeter.event(JSON.stringify({ type: "turn_start" }));
    const turn2NoToolMsg = {
      role: "assistant",
      timestamp: 6002,
      stopReason: "stop",
      content: [{ type: "text", text: "done" }],
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
    };
    crossTurnMeter.event(
      JSON.stringify({ type: "message_end", message: turn2NoToolMsg }),
    );
    crossTurnMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "read",
        args: {},
      }),
    );
    crossTurnMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "unrequested" }] },
        isError: false,
        durationMs: 5,
      }),
    );
    crossTurnMeter.event(
      JSON.stringify({
        type: "agent_end",
        messages: [turn1Msg, turn2NoToolMsg],
        willRetry: false,
      }),
    );
    crossTurnMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const crossExec = EXECUTION_SCHEMA.parse(crossTurnMeter.finish());
    expect(crossExec.coverage).toBe("partial");
    expect(crossTurnMeter.isComplete()).toBe(false);
    expect(crossTurnMeter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );
    expect(crossExec.requestedCalls.status).toBe("unknown");
    expect(crossExec.callStarts.status).toBe("unknown");

    // 2. Unmatched tool_execution_end / failure / blocked event in turn 2 under reused ID also fails.
    const orphanEndMeter = createMeter("bare-pi");
    orphanEndMeter.begin(req1);
    orphanEndMeter.observe(sseFrame);
    orphanEndMeter.begin(req1);
    orphanEndMeter.observe(sseFrame);
    orphanEndMeter.event(JSON.stringify({ type: "agent_start" }));
    orphanEndMeter.event(JSON.stringify({ type: "turn_start" }));
    orphanEndMeter.event(
      JSON.stringify({ type: "message_end", message: turn1Msg }),
    );
    orphanEndMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "read",
        args: {},
      }),
    );
    orphanEndMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 4,
      }),
    );
    orphanEndMeter.event(JSON.stringify({ type: "turn_start" }));
    orphanEndMeter.event(
      JSON.stringify({ type: "message_end", message: turn2NoToolMsg }),
    );
    orphanEndMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "blocked" }] },
        isError: true,
      }),
    );
    orphanEndMeter.event(
      JSON.stringify({
        type: "agent_end",
        messages: [turn1Msg, turn2NoToolMsg],
        willRetry: false,
      }),
    );
    orphanEndMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const orphanEndExec = EXECUTION_SCHEMA.parse(orphanEndMeter.finish());
    expect(orphanEndExec.coverage).toBe("partial");
    expect(orphanEndMeter.isComplete()).toBe(false);
    expect(orphanEndExec.callFailures.status).toBe("unknown");

    // 3. Legitimate ID reuse across two turns where BOTH turns request that ID scores complete.
    const validReuseMeter = createMeter("bare-pi");
    validReuseMeter.begin(req1);
    validReuseMeter.observe(sseFrame);
    validReuseMeter.begin(req1);
    validReuseMeter.observe(sseFrame);
    validReuseMeter.event(JSON.stringify({ type: "agent_start" }));
    validReuseMeter.event(JSON.stringify({ type: "turn_start" }));
    validReuseMeter.event(
      JSON.stringify({ type: "message_end", message: turn1Msg }),
    );
    validReuseMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "read",
        args: {},
      }),
    );
    validReuseMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "read",
        result: { content: [{ type: "text", text: "ok1" }] },
        isError: false,
        durationMs: 4,
      }),
    );
    validReuseMeter.event(JSON.stringify({ type: "turn_start" }));
    const turn2ReuseMsg = {
      role: "assistant",
      timestamp: 6003,
      stopReason: "stop",
      content: [
        { type: "toolCall", id: "reused-id", name: "edit", arguments: {} },
      ],
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 },
    };
    validReuseMeter.event(
      JSON.stringify({ type: "message_end", message: turn2ReuseMsg }),
    );
    validReuseMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "reused-id",
        toolName: "edit",
        args: {},
      }),
    );
    validReuseMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "reused-id",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok2" }] },
        isError: false,
        durationMs: 6,
      }),
    );
    validReuseMeter.event(
      JSON.stringify({
        type: "agent_end",
        messages: [turn1Msg, turn2ReuseMsg],
        willRetry: false,
      }),
    );
    validReuseMeter.recordProcessExit({
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const reuseExec = EXECUTION_SCHEMA.parse(validReuseMeter.finish());
    expect(reuseExec.coverage).toBe("complete");
    expect(validReuseMeter.isComplete()).toBe(true);
    expect(_observedValue(reuseExec.requestedCalls)).toBe(2);
    expect(_observedValue(reuseExec.callStarts)).toBe(2);
    expect(_observedValue(reuseExec.editEvents)).toBe(1);
    expect(_observedValue(reuseExec.callFailures)).toBe(0);
  });

  it("reconciles cleanly drained supervisor-timeout usage when pi emits a post-cut 0/0 error message_end", () => {
    const req1 = _buildSyntheticChatRequest("Fix CSV parser.");
    const turn1Sse = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":25,"prompt_tokens_details":{"cached_tokens":20}}}\n\ndata: [DONE]\n\n',
      "utf8",
    );
    const turn2EarlySse = Buffer.from(
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      "utf8",
    );
    const turn2DrainedSse = Buffer.from(
      'data: {"choices":[],"usage":{"prompt_tokens":150,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":50}}}\n\ndata: [DONE]\n\n',
      "utf8",
    );

    // 1. Mid-stream supervisor timeout: turn 1 succeeds, turn 2 is cut downstream and drained cleanly upstream,
    // while pi catches the severed socket before cgroup freeze and emits stopReason "error" with 0/0 usage.
    const timeoutMeter = createMeter("bare-pi");
    timeoutMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    timeoutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn1Sse,
      delivered: true,
    });
    timeoutMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });
    timeoutMeter.event(JSON.stringify({ type: "agent_start" }));
    timeoutMeter.event(JSON.stringify({ type: "turn_start" }));
    timeoutMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7001,
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "call-1", name: "edit", arguments: {} },
          ],
          usage: { input: 80, cacheRead: 20, cacheWrite: 0, output: 25 },
        },
      }),
    );
    timeoutMeter.event(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "edit",
        args: {},
      }),
    );
    timeoutMeter.event(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 8,
      }),
    );

    timeoutMeter.event(JSON.stringify({ type: "turn_start" }));
    timeoutMeter.onRequestStart({
      requestOrdinal: 2,
      body: req1,
      isInitial: false,
    });
    timeoutMeter.onRequestBytes({
      requestOrdinal: 2,
      chunk: turn2EarlySse,
      delivered: true,
    });
    timeoutMeter.markDeliveryCut();
    // Pi sees the cut socket during cgroup freeze latency and emits error message_end with 0/0 usage.
    timeoutMeter.event(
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
    // Upstream finishes draining cleanly with authoritative final usage.
    timeoutMeter.onRequestBytes({
      requestOrdinal: 2,
      chunk: turn2DrainedSse,
      delivered: false,
    });
    timeoutMeter.onRequestEnd({
      requestOrdinal: 2,
      statusCode: 200,
      interrupted: true,
      drained: true,
      drainFailed: false,
      error: false,
    });
    timeoutMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
      drainFailed: false,
    });

    const timeoutExec = EXECUTION_SCHEMA.parse(timeoutMeter.finish());
    expect(timeoutExec.coverage).toBe("complete");
    expect(timeoutMeter.isComplete()).toBe(true);
    expect(timeoutMeter.getFailureReasons()).toEqual([]);
    expect(timeoutExec.terminalReason).toBe("supervisor_timeout");
    expect(_observedValue(timeoutExec.firstPromptTokens)).toBe(100);
    expect(_observedValue(timeoutExec.inputTokens)).toBe(180);
    expect(_observedValue(timeoutExec.cacheReadTokens)).toBe(70);
    expect(_observedValue(timeoutExec.cacheWriteTokens)).toBe(0);
    expect(_observedValue(timeoutExec.outputTokens)).toBe(65);
    expect(_observedValue(timeoutExec.interruptedRequests)).toBe(1);
    expect(_observedValue(timeoutExec.drainedRequests)).toBe(1);
    expect(_observedValue(timeoutExec.requests)).toBe(2);
    expect(_observedValue(timeoutExec.turns)).toBe(2);
    expect(_observedValue(timeoutExec.errors)).toBe(1);

    // 2. Post-cut trailing 0/0 error message_end when pi starts a new turn against the cut relay
    // (no upstream request #2 accepted) must also reconcile cleanly without hasConflict.
    const trailingCutMeter = createMeter("bare-pi");
    trailingCutMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    trailingCutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn1Sse,
      delivered: true,
    });
    trailingCutMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });
    trailingCutMeter.event(JSON.stringify({ type: "agent_start" }));
    trailingCutMeter.event(JSON.stringify({ type: "turn_start" }));
    trailingCutMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7101,
          stopReason: "toolUse",
          content: [],
          usage: { input: 80, cacheRead: 20, cacheWrite: 0, output: 25 },
        },
      }),
    );
    trailingCutMeter.markDeliveryCut();
    trailingCutMeter.event(JSON.stringify({ type: "turn_start" }));
    trailingCutMeter.event(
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
    trailingCutMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
      drainFailed: false,
    });
    const trailingExec = EXECUTION_SCHEMA.parse(trailingCutMeter.finish());
    expect(trailingExec.coverage).toBe("complete");
    expect(trailingCutMeter.isComplete()).toBe(true);
    expect(_observedValue(trailingExec.firstPromptTokens)).toBe(100);
    expect(_observedValue(trailingExec.outputTokens)).toBe(25);

    // 3. Negative guard: pre-cut 0/0 error message_end against a non-interrupted upstream request MUST still fail.
    const preCutConflictMeter = createMeter("bare-pi");
    preCutConflictMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    preCutConflictMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn1Sse,
      delivered: true,
    });
    preCutConflictMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: false,
      drained: false,
      drainFailed: false,
      error: false,
    });
    preCutConflictMeter.event(JSON.stringify({ type: "agent_start" }));
    preCutConflictMeter.event(JSON.stringify({ type: "turn_start" }));
    preCutConflictMeter.event(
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
    preCutConflictMeter.recordProcessExit({
      exitCode: 1,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const preCutExec = EXECUTION_SCHEMA.parse(preCutConflictMeter.finish());
    expect(preCutExec.coverage).toBe("partial");
    expect(preCutConflictMeter.isComplete()).toBe(false);
    expect(preCutConflictMeter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    // 4. Negative guard: post-cut error message_end with non-zero conflicting usage MUST still fail.
    const nonZeroPostCutMeter = createMeter("bare-pi");
    nonZeroPostCutMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    nonZeroPostCutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn2EarlySse,
      delivered: true,
    });
    nonZeroPostCutMeter.event(JSON.stringify({ type: "agent_start" }));
    nonZeroPostCutMeter.event(JSON.stringify({ type: "turn_start" }));
    nonZeroPostCutMeter.markDeliveryCut();
    nonZeroPostCutMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7301,
          stopReason: "error",
          content: [],
          usage: { input: 99, cacheRead: 0, cacheWrite: 0, output: 5 },
        },
      }),
    );
    nonZeroPostCutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn2DrainedSse,
      delivered: false,
    });
    nonZeroPostCutMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: true,
      drained: true,
      drainFailed: false,
      error: false,
    });
    nonZeroPostCutMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const nonZeroExec = EXECUTION_SCHEMA.parse(nonZeroPostCutMeter.finish());
    expect(nonZeroExec.coverage).toBe("partial");
    expect(nonZeroPostCutMeter.isComplete()).toBe(false);
    expect(nonZeroPostCutMeter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    // 5. Negative guard: post-cut non-error stopReason ("stop") with 0/0 usage MUST still fail.
    const nonErrorPostCutMeter = createMeter("bare-pi");
    nonErrorPostCutMeter.onRequestStart({
      requestOrdinal: 1,
      body: req1,
      isInitial: true,
    });
    nonErrorPostCutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn2EarlySse,
      delivered: true,
    });
    nonErrorPostCutMeter.event(JSON.stringify({ type: "agent_start" }));
    nonErrorPostCutMeter.event(JSON.stringify({ type: "turn_start" }));
    nonErrorPostCutMeter.markDeliveryCut();
    nonErrorPostCutMeter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: 7401,
          stopReason: "stop",
          content: [],
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      }),
    );
    nonErrorPostCutMeter.onRequestBytes({
      requestOrdinal: 1,
      chunk: turn2DrainedSse,
      delivered: false,
    });
    nonErrorPostCutMeter.onRequestEnd({
      requestOrdinal: 1,
      statusCode: 200,
      interrupted: true,
      drained: true,
      drainFailed: false,
      error: false,
    });
    nonErrorPostCutMeter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
    });
    const nonErrorExec = EXECUTION_SCHEMA.parse(nonErrorPostCutMeter.finish());
    expect(nonErrorExec.coverage).toBe("partial");
    expect(nonErrorPostCutMeter.isComplete()).toBe(false);
    expect(nonErrorPostCutMeter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );
  });

  it("R4: invalidates interim usage followed by generated content, rejects in-band stream errors before [DONE], and accepts genuine terminal usage", () => {
    const req1 = _buildSyntheticChatRequest("Fix CSV parser.");

    const runDrainedTimeoutStream = (sseText: string) => {
      const meter = createMeter("bare-pi");
      meter.onRequestStart({
        requestOrdinal: 1,
        body: req1,
        isInitial: true,
      });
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
      return { meter, exec: EXECUTION_SCHEMA.parse(meter.finish()) };
    };

    // (a) Usage snapshot at 3 output tokens followed by more generated text and [DONE] -> MUST NOT be complete.
    const interimTextSse = [
      'data: {"choices":[{"index":0,"delta":{"content":"hel"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"lo more text"}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const interimText = runDrainedTimeoutStream(interimTextSse);
    expect(interimText.exec.coverage).not.toBe("complete");
    expect(interimText.meter.isComplete()).toBe(false);
    expect(interimText.exec.outputTokens.status).toBe("unknown");
    expect(interimText.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    // (a2) Usage snapshot followed by tool_calls or reasoning_content delta and [DONE] -> MUST NOT be complete.
    const interimToolSse = [
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"step 1"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const interimTool = runDrainedTimeoutStream(interimToolSse);
    expect(interimTool.exec.coverage).not.toBe("complete");
    expect(interimTool.meter.isComplete()).toBe(false);
    expect(interimTool.exec.outputTokens.status).toBe("unknown");

    // (b) In-band provider error object after usage snapshot and before [DONE] -> MUST fail closed.
    const inBandErrorSse = [
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"error":{"message":"upstream inference crashed","type":"server_error"}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const inBandError = runDrainedTimeoutStream(inBandErrorSse);
    expect(inBandError.exec.coverage).not.toBe("complete");
    expect(inBandError.meter.isComplete()).toBe(false);
    expect(inBandError.exec.outputTokens.status).toBe("unknown");
    expect(inBandError.meter.getFailureReasons()).toContain(
      "accounting_incomplete",
    );

    // (b2) SSE `event: error` frame before [DONE] -> MUST fail closed even if usage came before.
    const sseEventError = [
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'event: error\ndata: {"message":"stream aborted"}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const eventErrRes = runDrainedTimeoutStream(sseEventError);
    expect(eventErrRes.exec.coverage).not.toBe("complete");
    expect(eventErrRes.meter.isComplete()).toBe(false);
    expect(eventErrRes.exec.outputTokens.status).toBe("unknown");

    // (c) Control: interim usage -> more content -> genuine terminal usage (no content after) -> [DONE] passes!
    const validTerminalSse = [
      'data: {"choices":[{"index":0,"delta":{"content":"hel"}}],"usage":{"prompt_tokens":100,"completion_tokens":3}}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"lo world"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const validRes = runDrainedTimeoutStream(validTerminalSse);
    expect(validRes.exec.coverage).toBe("complete");
    expect(validRes.meter.isComplete()).toBe(true);
    expect(_observedValue(validRes.exec.outputTokens)).toBe(12);
    expect(validRes.meter.getFailureReasons()).toEqual([]);
  });
});
