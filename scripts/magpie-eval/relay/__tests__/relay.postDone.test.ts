import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeter } from "../../meter/meter.ts";
import { startLoopbackForwarder } from "../forwarder.ts";
import { startRelay } from "../relay.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import {
  createBareProbeFixture,
  startFakeUpstream,
} from "./relayTestHelpers.ts";
import type { BareProbeFixture, FakeUpstream } from "./relayTestHelpers.ts";

/** Reads an HTTP response body until `needle` appears, then cancels reader. */
async function _readUntilAndCancel(
  response: Response,
  needle: string,
): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  return text;
}

/** Builds a valid follow-up turn body matching `LATER_TURN_REQUEST_SCHEMA`. */
function _buildFollowUpBody(): string {
  return JSON.stringify({
    model: "inkling-2-mini-128k",
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_tokens: 4096,
    messages: [
      { role: "user", content: "Start." },
      { role: "assistant", content: "step1" },
      { role: "user", content: "Continue." },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file.",
          parameters: { type: "object" },
        },
      },
    ],
  });
}

/** Starts a fake upstream that holds Request 1 open after flushing chunks. */
async function _startPostDoneHoldUpstream(
  firstChunks: readonly string[],
): Promise<{
  upstream: FakeUpstream;
  firstFlushed: Promise<void>;
  releaseFirstEof: () => void;
  events: string[];
}> {
  const events: string[] = [];
  let notifyFlushed: (() => void) | undefined;
  let releaseFirstEof: (() => void) | undefined;
  const firstFlushed = new Promise<void>((resolvePromise) => {
    notifyFlushed = resolvePromise;
  });
  let requestCount = 0;
  const upstream = await startFakeUpstream(async (_req, _body, response) => {
    requestCount += 1;
    const callNumber = requestCount;
    events.push(`start:${callNumber}`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (callNumber === 1) {
      for (const chunk of firstChunks) {
        response.write(chunk);
      }
      notifyFlushed?.();
      await new Promise<void>((resolvePromise) => {
        releaseFirstEof = resolvePromise;
      });
      events.push("end:1");
      response.end();
      return;
    }
    response.end(
      'data: {"choices":[{"delta":{"content":"step2"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":140,"completion_tokens":15}}\n\ndata: [DONE]\n\n',
    );
    events.push(`end:${callNumber}`);
  });
  return {
    upstream,
    firstFlushed,
    releaseFirstEof: () => {
      releaseFirstEof?.();
    },
    events,
  };
}

/** Feeds two normal pi assistant turns into `meter` and closes exit cleanly. */
function _recordTwoCleanPiTurns(meter: ReturnType<typeof createMeter>): void {
  const turns = [
    {
      id: "m1",
      input: 100,
      output: 20,
      stopReason: "toolUse",
    },
    {
      id: "m2",
      input: 140,
      output: 15,
      stopReason: "stop",
    },
  ] as const;
  for (const turn of turns) {
    meter.event(JSON.stringify({ type: "turn_start" }));
    meter.event(
      JSON.stringify({
        type: "message_end",
        message: {
          id: turn.id,
          role: "assistant",
          stopReason: turn.stopReason,
          content: [{ type: "text", text: "ok" }],
          usage: {
            input: turn.input,
            cacheRead: 0,
            cacheWrite: 0,
            output: turn.output,
          },
        },
      }),
    );
  }
  meter.event(JSON.stringify({ type: "agent_end", messages: [] }));
  meter.recordProcessExit({
    exitCode: 0,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
    drainFailed: false,
  });
}

describe("Relay post-[DONE] EOF serialization and interruption semantics", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("serializes a follow-up turn arriving after [DONE] before upstream EOF", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[{"delta":{"content":"step1"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n',
      "data: [DO",
      "NE]\n\n",
    ]);
    const meter = createMeter("bare-pi");
    const endEvents: RelayRequestEndEvent[] = [];
    const authToken = "f".repeat(48);
    const relay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      listenHost: "127.0.0.1",
      listenPort: 0,
      authToken,
      begin: () => {},
      observe: () => {},
      onRequestStart: (event) => {
        meter.onRequestStart(event);
      },
      onRequestBytes: (event) => {
        meter.onRequestBytes(event);
      },
      onRequestEnd: (event) => {
        endEvents.push(event);
        meter.onRequestEnd(event);
      },
    });
    const forwarder = await startLoopbackForwarder({
      upstreamUrl: relay.url!.origin,
      authToken,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      const firstRes = await fetch(
        `${forwarder.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      expect(firstRes.status).toBe(200);
      await staged.firstFlushed;
      const firstText = await _readUntilAndCancel(firstRes, "[DONE]");
      expect(firstText).toContain("[DONE]");

      // Follow-up arrives immediately while upstream Request 1 still holds EOF.
      const secondPromise = fetch(
        `${forwarder.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 30);
      });
      // Request 2 must not hit upstream before Request 1 finishes EOF.
      expect(staged.events).toEqual(["start:1"]);

      // A concurrent third request while Request 2 is waiting must get 409.
      const parallelRes = await fetch(
        `${forwarder.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      expect(parallelRes.status).toBe(409);

      staged.releaseFirstEof();
      const secondRes = await secondPromise;
      expect(secondRes.status).toBe(200);
      expect(await secondRes.text()).toContain("step2");
      expect(staged.events).toEqual(["start:1", "end:1", "start:2", "end:2"]);

      expect(endEvents).toHaveLength(2);
      expect(endEvents[0]?.interrupted).toBe(false);
      expect(endEvents[0]?.drained).toBe(false);
      expect(endEvents[1]?.interrupted).toBe(false);

      _recordTwoCleanPiTurns(meter);
      const execution = meter.finish();
      expect(execution.coverage).toBe("complete");
      expect(execution.terminalReason).toBe("normal_stop");
      expect(execution.interruptedRequests).toEqual({
        status: "observed",
        value: 0,
      });
      expect(execution.drainedRequests).toEqual({
        status: "observed",
        value: 0,
      });
      expect(execution.firstPromptTokens).toEqual({
        status: "observed",
        value: 100,
      });
      expect(execution.inputTokens).toEqual({
        status: "observed",
        value: 240,
      });
      expect(execution.outputTokens).toEqual({
        status: "observed",
        value: 35,
      });
    } finally {
      staged.releaseFirstEof();
      await forwarder.close();
      await relay.close();
      await staged.upstream.close();
    }
  });

  it("still denies 409 when [DONE] appears only inside JSON content text", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[{"delta":{"content":"literal [DONE] text"}}]}\n\n',
    ]);
    const relay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const firstPromise = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await staged.firstFlushed;
      const parallelRes = await fetch(
        `${relay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      expect(parallelRes.status).toBe(409);
      staged.releaseFirstEof();
      await (await firstPromise).text();
    } finally {
      staged.releaseFirstEof();
      await relay.close();
      await staged.upstream.close();
    }
  });

  it("wakes a waiting post-[DONE] follow-up immediately with 503 on cutDelivery", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      "data: [DONE]\n\n",
    ]);
    const relay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const firstRes = await fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await staged.firstFlushed;
      await _readUntilAndCancel(firstRes, "[DONE]");

      const waitingSecond = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: _buildFollowUpBody(),
      }).catch((error: unknown) => {
        return error;
      });
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      relay.cutDelivery();
      const outcome = await waitingSecond;
      if (outcome instanceof Response) {
        expect(outcome.status).toBe(503);
      }
      expect(staged.upstream.requests).toHaveLength(1);
      staged.releaseFirstEof();
      await relay.drain();
    } finally {
      staged.releaseFirstEof();
      await relay.close();
      await staged.upstream.close();
    }
  });

  it("still marks interrupted and drained if cutDelivery hits an open socket after [DONE]", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      "data: [DONE]\n\n",
    ]);
    const endEvents: RelayRequestEndEvent[] = [];
    const relay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        endEvents.push(event);
      },
    });
    try {
      const response = await fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await staged.firstFlushed;
      // Do NOT cancel reader: socket stays open when supervisor cuts delivery.
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 20);
      });
      relay.cutDelivery();
      await response.text().catch(() => {});
      staged.releaseFirstEof();
      await relay.drain();
      expect(endEvents).toHaveLength(1);
      expect(endEvents[0]?.interrupted).toBe(true);
      expect(endEvents[0]?.drained).toBe(true);
    } finally {
      staged.releaseFirstEof();
      await relay.close();
      await staged.upstream.close();
    }
  });
});
