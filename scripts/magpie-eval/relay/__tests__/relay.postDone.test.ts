import { EventEmitter } from "node:events";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeter } from "../../meter/meter.ts";
import { handleChatRequest } from "../chatStream.ts";
import { startLoopbackForwarder } from "../forwarder.ts";
import { startRelay } from "../relay.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import type { RelayState } from "../relayTypes.ts";
import { getLocalUpstreamFromUrl } from "../upstream.ts";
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
      });
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      relay.cutDelivery();
      const outcome = await waitingSecond;
      expect(outcome.status).toBe(503);
      expect(await outcome.json()).toEqual({ error: "relay_cut" });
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
      const waitingSecond = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: _buildFollowUpBody(),
      });
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      relay.cutDelivery();
      const [firstErrOrText, secondRes] = await Promise.all([
        response.text().catch((err: unknown) => {
          return err;
        }),
        waitingSecond,
      ]);
      expect(secondRes.status).toBe(503);
      expect(await secondRes.json()).toEqual({ error: "relay_cut" });
      expect(firstErrOrText instanceof Error).toBe(true);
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

  it("does not exempt a backpressured or errored terminal [DONE] write (I1)", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const endEvents: RelayRequestEndEvent[] = [];
    const pinned = await getLocalUpstreamFromUrl(staged.upstream.url);
    const createTestState = (): RelayState => {
      return {
        pinned,
        options: {
          upstream: staged.upstream.url,
          arm: "bare-pi",
          begin: () => {},
          observe: () => {},
          onRequestEnd: (event) => {
            endEvents.push(event);
          },
        },
        server: {} as Server,
        socketPath: undefined,
        authToken: undefined,
        clientSockets: new Set<Socket>(),
        activeChat: undefined,
        chatClaimed: false,
        pendingPostDoneWaiter: undefined,
        completedChatCount: 0,
        nextRequestOrdinal: 0,
        deliveryCut: false,
        closed: false,
        revokePromise: undefined,
      };
    };
    class ControlledResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      headersSent = false;
      socket: Socket | null = null;
      chunks: Buffer[] = [];
      returnImmediate: boolean;
      invokeCallback: boolean;
      constructor(returnImmediate = false, invokeCallback = false) {
        super();
        this.returnImmediate = returnImmediate;
        this.invokeCallback = invokeCallback;
      }
      writeHead(): this {
        this.headersSent = true;
        return this;
      }
      write(
        chunk: Buffer | string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        this.chunks.push(
          typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk,
        );
        if (this.invokeCallback && callback !== undefined) {
          queueMicrotask(() => {
            callback(null);
          });
        }
        return this.returnImmediate;
      }
      end(): this {
        this.writableEnded = true;
        return this;
      }
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }
    const state = createTestState();
    try {
      const bodyBuffer = Buffer.from(
        JSON.stringify(fixture.validBareRequest),
        "utf8",
      );
      const req = Readable.from([bodyBuffer]) as unknown as IncomingMessage;
      const res = new ControlledResponse(false, false);
      await handleChatRequest(state, req, res as unknown as ServerResponse);
      await staged.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      // Backpressured write queued [DONE] without draining: must NOT be delivered.
      expect(Buffer.concat(res.chunks).toString("utf8")).toContain("[DONE]");
      expect(state.activeChat?.doneSentinelDelivered).toBe(false);

      // Emit downstream write error before drain, then close upstream cleanly.
      res.emit("error", new Error("EPIPE"));
      res.destroyed = true;
      res.emit("close");
      staged.releaseFirstEof();
      await state.activeChat?.donePromise;

      expect(endEvents).toHaveLength(1);
      expect(endEvents[0]?.interrupted).toBe(true);
      expect(endEvents[0]?.drained).toBe(true);
      expect(endEvents[0]?.error).toBe(true);
    } finally {
      staged.releaseFirstEof();
      await staged.upstream.close();
    }

    // Also verify a downstream write error AFTER [DONE] flushes is still an error,
    // while a clean drain followed by close IS exempt.
    const stagedCleanDrain = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const drainEndEvents: RelayRequestEndEvent[] = [];
    const drainState: RelayState = {
      pinned: await getLocalUpstreamFromUrl(stagedCleanDrain.upstream.url),
      options: {
        upstream: stagedCleanDrain.upstream.url,
        arm: "bare-pi",
        begin: () => {},
        observe: () => {},
        onRequestEnd: (event) => {
          drainEndEvents.push(event);
        },
      },
      server: {} as Server,
      socketPath: undefined,
      authToken: undefined,
      clientSockets: new Set<Socket>(),
      activeChat: undefined,
      chatClaimed: false,
      pendingPostDoneWaiter: undefined,
      completedChatCount: 0,
      nextRequestOrdinal: 0,
      deliveryCut: false,
      closed: false,
      revokePromise: undefined,
    };
    try {
      const req = Readable.from([
        Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      ]) as unknown as IncomingMessage;
      const res = new ControlledResponse(false, false);
      await handleChatRequest(
        drainState,
        req,
        res as unknown as ServerResponse,
      );
      await stagedCleanDrain.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      expect(drainState.activeChat?.doneSentinelDelivered).toBe(false);
      res.emit("drain");
      expect(drainState.activeChat?.doneSentinelDelivered).toBe(true);
      res.emit("close");
      stagedCleanDrain.releaseFirstEof();
      await drainState.activeChat?.donePromise;
      expect(drainEndEvents[0]?.interrupted).toBe(false);
      expect(drainEndEvents[0]?.drained).toBe(false);
      expect(drainEndEvents[0]?.error).toBe(false);
    } finally {
      stagedCleanDrain.releaseFirstEof();
      await stagedCleanDrain.upstream.close();
    }

    // Even after [DONE] flushes, an explicit downstream write error is NOT exempt.
    const stagedPostFlushErr = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const postErrEvents: RelayRequestEndEvent[] = [];
    const postErrState: RelayState = {
      pinned: await getLocalUpstreamFromUrl(stagedPostFlushErr.upstream.url),
      options: {
        upstream: stagedPostFlushErr.upstream.url,
        arm: "bare-pi",
        begin: () => {},
        observe: () => {},
        onRequestEnd: (event) => {
          postErrEvents.push(event);
        },
      },
      server: {} as Server,
      socketPath: undefined,
      authToken: undefined,
      clientSockets: new Set<Socket>(),
      activeChat: undefined,
      chatClaimed: false,
      pendingPostDoneWaiter: undefined,
      completedChatCount: 0,
      nextRequestOrdinal: 0,
      deliveryCut: false,
      closed: false,
      revokePromise: undefined,
    };
    try {
      const req = Readable.from([
        Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      ]) as unknown as IncomingMessage;
      const res = new ControlledResponse(true, true);
      await handleChatRequest(
        postErrState,
        req,
        res as unknown as ServerResponse,
      );
      await stagedPostFlushErr.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      expect(postErrState.activeChat?.doneSentinelDelivered).toBe(true);
      res.emit("error", new Error("ECONNRESET"));
      res.destroyed = true;
      res.emit("close");
      stagedPostFlushErr.releaseFirstEof();
      await postErrState.activeChat?.donePromise;
      expect(postErrEvents[0]?.interrupted).toBe(true);
      expect(postErrEvents[0]?.drained).toBe(true);
      expect(postErrEvents[0]?.error).toBe(true);
    } finally {
      stagedPostFlushErr.releaseFirstEof();
      await stagedPostFlushErr.upstream.close();
    }
  });

  it("releases the single removable wake callback when post-[DONE] waits abort or time out (M1)", async () => {
    const staged = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const pinned = await getLocalUpstreamFromUrl(staged.upstream.url);
    const state: RelayState = {
      pinned,
      options: {
        upstream: staged.upstream.url,
        arm: "bare-pi",
        drainTimeoutMs: 40,
        begin: () => {},
        observe: () => {},
      },
      server: {} as Server,
      socketPath: undefined,
      authToken: undefined,
      clientSockets: new Set<Socket>(),
      activeChat: undefined,
      chatClaimed: false,
      pendingPostDoneWaiter: undefined,
      completedChatCount: 0,
      nextRequestOrdinal: 0,
      deliveryCut: false,
      closed: false,
      revokePromise: undefined,
    };
    class WaiterResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      headersSent = false;
      socket: Socket | null = null;
      statusCode = 0;
      writeHead(status: number): this {
        this.statusCode = status;
        this.headersSent = true;
        return this;
      }
      write(
        _chunk: Buffer | string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        callback?.(null);
        return true;
      }
      end(): this {
        this.writableEnded = true;
        return this;
      }
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }
    try {
      const req1 = Readable.from([
        Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      ]) as unknown as IncomingMessage;
      const res1 = new WaiterResponse();
      await handleChatRequest(state, req1, res1 as unknown as ServerResponse);
      await staged.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      expect(state.activeChat?.doneSentinelDelivered).toBe(true);
      expect(state.activeChat?.onSettledWake).toBeUndefined();

      // Three sequential waiters that disconnect or time out must each release the slot.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const waiterReq = Readable.from([
          Buffer.from(_buildFollowUpBody(), "utf8"),
        ]) as unknown as IncomingMessage;
        const waiterRes = new WaiterResponse();
        const waitPromise = handleChatRequest(
          state,
          waiterReq,
          waiterRes as unknown as ServerResponse,
        );
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 5);
        });
        expect(state.activeChat?.onSettledWake).toBeTypeOf("function");
        if (attempt < 2) {
          waiterRes.destroyed = true;
          waiterRes.emit("close");
        }
        await waitPromise;
        expect(state.activeChat?.onSettledWake).toBeUndefined();
        expect(state.pendingPostDoneWaiter).toBeUndefined();
      }
      staged.releaseFirstEof();
      await state.activeChat?.donePromise;
    } finally {
      staged.releaseFirstEof();
      await staged.upstream.close();
    }
  });

  it("matches OpenAI 7.59.0 exact [DONE] payload and CR/CRLF line endings (I2)", async () => {
    // 1. Trailing whitespace after [DONE] must NOT be treated as terminal.
    const trailingSpace = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      "data: [DONE] \n\n",
    ]);
    const trailingEndEvents: RelayRequestEndEvent[] = [];
    const trailingRelay = await startRelay({
      upstream: trailingSpace.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        trailingEndEvents.push(event);
      },
    });
    try {
      const res1 = await fetch(
        `${trailingRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      await trailingSpace.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE] ");
      const followUp = await fetch(
        `${trailingRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      expect(followUp.status).toBe(409);
      trailingSpace.releaseFirstEof();
      await trailingRelay.drain();
      expect(trailingEndEvents).toHaveLength(1);
      expect(trailingEndEvents[0]?.interrupted).toBe(true);
      expect(trailingEndEvents[0]?.drained).toBe(true);
    } finally {
      trailingSpace.releaseFirstEof();
      await trailingRelay.close();
      await trailingSpace.upstream.close();
    }

    // 2. Bare CR double line ending (`data: [DONE]\r\r`) IS terminal.
    const bareCr = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\r\r',
      "data: [DONE]\r\r",
    ]);
    const crEndEvents: RelayRequestEndEvent[] = [];
    const crRelay = await startRelay({
      upstream: bareCr.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        crEndEvents.push(event);
      },
    });
    try {
      const res1 = await fetch(`${crRelay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await bareCr.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${crRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      bareCr.releaseFirstEof();
      const res2 = await secondPromise;
      expect(res2.status).toBe(200);
      expect(await res2.text()).toContain("step2");
      expect(crEndEvents[0]?.interrupted).toBe(false);
      expect(crEndEvents[0]?.drained).toBe(false);
    } finally {
      bareCr.releaseFirstEof();
      await crRelay.close();
      await bareCr.upstream.close();
    }

    // 3. Split single CRLF (`data: [DONE]\r`, `\n`) without blank line is NOT yet terminal.
    const splitSingleCrlf = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\r\n\r\n',
      "data: [DONE]\r",
      "\n",
    ]);
    const splitRelay = await startRelay({
      upstream: splitSingleCrlf.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const res1 = await fetch(
        `${splitRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      await splitSingleCrlf.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]\r\n");
      const followUp = await fetch(
        `${splitRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      expect(followUp.status).toBe(409);
      splitSingleCrlf.releaseFirstEof();
      await splitRelay.drain();
    } finally {
      splitSingleCrlf.releaseFirstEof();
      await splitRelay.close();
      await splitSingleCrlf.upstream.close();
    }

    // 4. Split CRLF blank line (`["data: [DONE]\r", "\n\r", "\n"]`) IS terminal.
    const splitDoubleCrlf = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\r\n\r\n',
      "data: [DONE]\r",
      "\n\r",
      "\n",
    ]);
    const splitDoneEvents: RelayRequestEndEvent[] = [];
    const splitDoneRelay = await startRelay({
      upstream: splitDoubleCrlf.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        splitDoneEvents.push(event);
      },
    });
    try {
      const res1 = await fetch(
        `${splitDoneRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      await splitDoubleCrlf.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${splitDoneRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      splitDoubleCrlf.releaseFirstEof();
      const res2 = await secondPromise;
      expect(res2.status).toBe(200);
      expect(splitDoneEvents[0]?.interrupted).toBe(false);
      expect(splitDoneEvents[0]?.drained).toBe(false);
    } finally {
      splitDoubleCrlf.releaseFirstEof();
      await splitDoneRelay.close();
      await splitDoubleCrlf.upstream.close();
    }
  });

  it("waits for pending terminal write completion after upstream EOF before finalizing (R1)", async () => {
    class HeldCallbackResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      headersSent = false;
      socket: Socket | null = null;
      callbacks: Array<(error?: Error | null) => void> = [];
      writeHead(): this {
        this.headersSent = true;
        return this;
      }
      write(
        _chunk: Buffer | string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        if (callback !== undefined) {
          this.callbacks.push(callback);
        }
        return true;
      }
      end(): this {
        this.writableEnded = true;
        return this;
      }
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }

    const runHeldScenario = async (options: {
      drainTimeoutMs?: number;
      afterEof: (res: HeldCallbackResponse) => void;
    }): Promise<{
      endEvents: RelayRequestEndEvent[];
      res: HeldCallbackResponse;
    }> => {
      const staged = await _startPostDoneHoldUpstream([
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
      ]);
      const endEvents: RelayRequestEndEvent[] = [];
      const state: RelayState = {
        pinned: await getLocalUpstreamFromUrl(staged.upstream.url),
        options: {
          upstream: staged.upstream.url,
          arm: "bare-pi",
          drainTimeoutMs: options.drainTimeoutMs,
          begin: () => {},
          observe: () => {},
          onRequestEnd: (event) => {
            endEvents.push(event);
          },
        },
        server: {} as Server,
        socketPath: undefined,
        authToken: undefined,
        clientSockets: new Set<Socket>(),
        activeChat: undefined,
        chatClaimed: false,
        pendingPostDoneWaiter: undefined,
        completedChatCount: 0,
        nextRequestOrdinal: 0,
        deliveryCut: false,
        closed: false,
        revokePromise: undefined,
      };
      const res = new HeldCallbackResponse();
      try {
        const req = Readable.from([
          Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
        ]) as unknown as IncomingMessage;
        await handleChatRequest(state, req, res as unknown as ServerResponse);
        await staged.firstFlushed;
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 25);
        });
        expect(res.callbacks.length).toBeGreaterThanOrEqual(1);
        const donePromise = state.activeChat!.donePromise;
        // Upstream reaches EOF while the terminal write callback is still pending.
        staged.releaseFirstEof();
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 25);
        });
        expect(endEvents).toHaveLength(0);
        options.afterEof(res);
        await donePromise;
        return { endEvents, res };
      } finally {
        staged.releaseFirstEof();
        await staged.upstream.close();
      }
    };

    // 1. Held write callback fails AFTER upstream EOF -> explicit failure.
    const failedAfterEof = await runHeldScenario({
      afterEof: (res) => {
        res.callbacks.forEach((cb) => {
          cb(new Error("EPIPE"));
        });
      },
    });
    expect(failedAfterEof.endEvents).toHaveLength(1);
    expect(failedAfterEof.endEvents[0]?.statusCode).toBe(200);
    expect(failedAfterEof.endEvents[0]?.interrupted).toBe(true);
    expect(failedAfterEof.endEvents[0]?.drained).toBe(true);
    expect(failedAfterEof.endEvents[0]?.error).toBe(true);

    // 2. Held write callback succeeds AFTER upstream EOF -> clean completion.
    const okAfterEof = await runHeldScenario({
      afterEof: (res) => {
        res.callbacks.forEach((cb) => {
          cb(null);
        });
      },
    });
    expect(okAfterEof.endEvents).toHaveLength(1);
    expect(okAfterEof.endEvents[0]?.interrupted).toBe(false);
    expect(okAfterEof.endEvents[0]?.drained).toBe(false);
    expect(okAfterEof.endEvents[0]?.error).toBe(false);

    // 3. Downstream closes AFTER upstream EOF (and response.end()) without completing write.
    const closedAfterEof = await runHeldScenario({
      afterEof: (res) => {
        res.emit("close");
      },
    });
    expect(closedAfterEof.endEvents).toHaveLength(1);
    expect(closedAfterEof.endEvents[0]?.interrupted).toBe(true);
    expect(closedAfterEof.endEvents[0]?.drained).toBe(true);
    expect(closedAfterEof.endEvents[0]?.error).toBe(true);

    // 4. Held write callback never fires -> bounded close destroys response and records failure.
    const timedOutAfterEof = await runHeldScenario({
      drainTimeoutMs: 60,
      afterEof: () => {},
    });
    expect(timedOutAfterEof.res.destroyed).toBe(true);
    expect(timedOutAfterEof.endEvents).toHaveLength(1);
    expect(timedOutAfterEof.endEvents[0]?.interrupted).toBe(true);
    expect(timedOutAfterEof.endEvents[0]?.drained).toBe(true);
    expect(timedOutAfterEof.endEvents[0]?.error).toBe(true);
  });

  it("classifies destroyed response with pending terminal write and bounds post-sentinel close wait (F1)", async () => {
    class MultiWriteControlledResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      headersSent = false;
      socket: Socket | null = null;
      callbacks: Array<(error?: Error | null) => void> = [];
      autoAckFirst: boolean;
      constructor(autoAckFirst: boolean) {
        super();
        this.autoAckFirst = autoAckFirst;
      }
      writeHead(): this {
        this.headersSent = true;
        return this;
      }
      write(
        _chunk: Buffer | string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        const index = this.callbacks.length;
        if (callback !== undefined) {
          this.callbacks.push(callback);
          if (this.autoAckFirst && index === 0) {
            queueMicrotask(() => {
              callback(null);
            });
          }
        }
        return true;
      }
      end(): this {
        this.writableEnded = true;
        return this;
      }
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }

    const createControlledState = async (
      upstreamUrl: URL,
      endEvents: RelayRequestEndEvent[],
      drainTimeoutMs?: number,
    ): Promise<RelayState> => {
      return {
        pinned: await getLocalUpstreamFromUrl(upstreamUrl),
        options: {
          upstream: upstreamUrl,
          arm: "bare-pi",
          drainTimeoutMs,
          begin: () => {},
          observe: () => {},
          onRequestEnd: (event) => {
            endEvents.push(event);
          },
        },
        server: {} as Server,
        socketPath: undefined,
        authToken: undefined,
        clientSockets: new Set<Socket>(),
        activeChat: undefined,
        chatClaimed: false,
        pendingPostDoneWaiter: undefined,
        completedChatCount: 0,
        nextRequestOrdinal: 0,
        deliveryCut: false,
        closed: false,
        revokePromise: undefined,
      };
    };

    // 1. Response destroyed before close & EOF while terminal [DONE] write is unconfirmed.
    const destroyedStaged = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const destroyedEvents: RelayRequestEndEvent[] = [];
    try {
      const state = await createControlledState(
        destroyedStaged.upstream.url,
        destroyedEvents,
      );
      const res = new MultiWriteControlledResponse(false);
      const req = Readable.from([
        Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      ]) as unknown as IncomingMessage;
      await handleChatRequest(state, req, res as unknown as ServerResponse);
      await destroyedStaged.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      expect(res.callbacks).toHaveLength(1);
      expect(state.activeChat?.doneSentinelDelivered).toBe(false);
      const donePromise = state.activeChat!.donePromise;
      // Destroy response BEFORE close event and BEFORE upstream EOF.
      res.destroyed = true;
      destroyedStaged.releaseFirstEof();
      await donePromise;
      // Pending write callback fails after destruction and EOF.
      res.callbacks[0]?.(new Error("EPIPE"));
      res.emit("close");
      expect(destroyedEvents).toHaveLength(1);
      expect(destroyedEvents[0]?.statusCode).toBe(200);
      expect(destroyedEvents[0]?.interrupted).toBe(true);
      expect(destroyedEvents[0]?.drained).toBe(true);
      expect(destroyedEvents[0]?.error).toBe(true);
    } finally {
      destroyedStaged.releaseFirstEof();
      await destroyedStaged.upstream.close();
    }

    // Helper for post-sentinel trailing SSE comment chunk scenarios.
    const runPostSentinelCommentScenario = async (options: {
      drainTimeoutMs?: number;
      closeBeforeEof?: boolean;
      afterClose: (res: MultiWriteControlledResponse) => void;
    }): Promise<RelayRequestEndEvent[]> => {
      let notifyCommentFlushed: (() => void) | undefined;
      let releaseEof: (() => void) | undefined;
      const commentFlushed = new Promise<void>((resolvePromise) => {
        notifyCommentFlushed = resolvePromise;
      });
      const upstream = await startFakeUpstream(
        async (_req, _body, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(
            'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
          );
          await new Promise((resolveWait) => {
            setTimeout(resolveWait, 20);
          });
          response.write(": trailing-comment\n\n");
          notifyCommentFlushed?.();
          await new Promise<void>((resolvePromise) => {
            releaseEof = resolvePromise;
          });
          response.end();
        },
      );
      const events: RelayRequestEndEvent[] = [];
      try {
        const state = await createControlledState(
          upstream.url,
          events,
          options.drainTimeoutMs,
        );
        const res = new MultiWriteControlledResponse(true);
        const req = Readable.from([
          Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
        ]) as unknown as IncomingMessage;
        await handleChatRequest(state, req, res as unknown as ServerResponse);
        await commentFlushed;
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 25);
        });
        expect(res.callbacks.length).toBeGreaterThanOrEqual(2);
        expect(state.activeChat?.doneSentinelDelivered).toBe(true);
        const donePromise = state.activeChat!.donePromise;
        if (options.closeBeforeEof === true) {
          res.emit("close");
          releaseEof?.();
        } else {
          releaseEof?.();
          await new Promise((resolveWait) => {
            setTimeout(resolveWait, 25);
          });
          expect(events).toHaveLength(0);
          res.emit("close");
        }
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 20);
        });
        // Close must NOT immediately publish clean end while later write is pending.
        expect(events).toHaveLength(0);
        options.afterClose(res);
        await donePromise;
        return events;
      } finally {
        releaseEof?.();
        await upstream.close();
      }
    };

    // 2a. Post-sentinel trailing comment pending at EOF, close fires BEFORE write error.
    const closeBeforeErrEvents = await runPostSentinelCommentScenario({
      afterClose: (res) => {
        res.callbacks.slice(1).forEach((cb) => {
          cb(new Error("EPIPE"));
        });
      },
    });
    expect(closeBeforeErrEvents).toHaveLength(1);
    expect(closeBeforeErrEvents[0]?.statusCode).toBe(200);
    expect(closeBeforeErrEvents[0]?.interrupted).toBe(true);
    expect(closeBeforeErrEvents[0]?.drained).toBe(true);
    expect(closeBeforeErrEvents[0]?.error).toBe(true);

    // 2b. Same post-sentinel trailing comment, close fires BEFORE upstream EOF, then error.
    const closeBeforeEofErrEvents = await runPostSentinelCommentScenario({
      closeBeforeEof: true,
      afterClose: (res) => {
        res.callbacks.slice(1).forEach((cb) => {
          cb(new Error("ECONNRESET"));
        });
      },
    });
    expect(closeBeforeEofErrEvents).toHaveLength(1);
    expect(closeBeforeEofErrEvents[0]?.interrupted).toBe(true);
    expect(closeBeforeEofErrEvents[0]?.drained).toBe(true);
    expect(closeBeforeEofErrEvents[0]?.error).toBe(true);

    // 2c. Post-sentinel trailing comment succeeds after close -> clean completion.
    const closeThenOkEvents = await runPostSentinelCommentScenario({
      afterClose: (res) => {
        res.callbacks.slice(1).forEach((cb) => {
          cb(null);
        });
      },
    });
    expect(closeThenOkEvents).toHaveLength(1);
    expect(closeThenOkEvents[0]?.interrupted).toBe(false);
    expect(closeThenOkEvents[0]?.drained).toBe(false);
    expect(closeThenOkEvents[0]?.error).toBe(false);

    // 2d. Post-sentinel trailing comment never settles after close -> bounded timeout failure.
    const closeThenTimeoutEvents = await runPostSentinelCommentScenario({
      drainTimeoutMs: 60,
      afterClose: () => {},
    });
    expect(closeThenTimeoutEvents).toHaveLength(1);
    expect(closeThenTimeoutEvents[0]?.interrupted).toBe(true);
    expect(closeThenTimeoutEvents[0]?.drained).toBe(true);
    expect(closeThenTimeoutEvents[0]?.error).toBe(true);
  });

  it("reconciles response destruction after EOF waiter installation without recursive stack overflow (I1)", async () => {
    class HeldWriteResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      headersSent = false;
      socket: Socket | null = null;
      callbacks: Array<(error?: Error | null) => void> = [];
      #resolveHeldWrite!: () => void;
      #resolveFinishListenerInstalled!: () => void;
      readonly heldWriteInvoked: Promise<void>;
      readonly finishListenerInstalled: Promise<void>;
      constructor() {
        super();
        this.heldWriteInvoked = new Promise<void>((resolveWait) => {
          this.#resolveHeldWrite = resolveWait;
        });
        this.finishListenerInstalled = new Promise<void>((resolveWait) => {
          this.#resolveFinishListenerInstalled = resolveWait;
        });
      }
      override once(...args: Parameters<EventEmitter["once"]>): this {
        super.once(...args);
        if (args[0] === "finish") {
          this.#resolveFinishListenerInstalled();
        }
        return this;
      }
      writeHead(): this {
        this.headersSent = true;
        return this;
      }
      write(
        _chunk: Buffer | string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        if (callback !== undefined) {
          this.callbacks.push(callback);
          this.#resolveHeldWrite();
        }
        return true;
      }
      end(): this {
        this.writableEnded = true;
        return this;
      }
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }

    const triggers: ReadonlyArray<"close" | "error" | "finish"> = [
      "close",
      "error",
      "finish",
    ];
    for (const trigger of triggers) {
      const staged = await _startPostDoneHoldUpstream([
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
      ]);
      const endEvents: RelayRequestEndEvent[] = [];
      const state: RelayState = {
        pinned: await getLocalUpstreamFromUrl(staged.upstream.url),
        options: {
          upstream: staged.upstream.url,
          arm: "bare-pi",
          begin: () => {},
          observe: () => {},
          onRequestEnd: (event) => {
            endEvents.push(event);
          },
        },
        server: {} as Server,
        socketPath: undefined,
        authToken: undefined,
        clientSockets: new Set<Socket>(),
        activeChat: undefined,
        chatClaimed: false,
        pendingPostDoneWaiter: undefined,
        completedChatCount: 0,
        nextRequestOrdinal: 0,
        deliveryCut: false,
        closed: false,
        revokePromise: undefined,
      };
      try {
        const res = new HeldWriteResponse();
        const req = Readable.from([
          Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
        ]) as unknown as IncomingMessage;
        await handleChatRequest(state, req, res as unknown as ServerResponse);
        await staged.firstFlushed;
        await res.heldWriteInvoked;
        expect(res.callbacks.length).toBeGreaterThanOrEqual(1);
        expect(state.activeChat?.doneSentinelDelivered).toBe(false);
        expect(res.listenerCount("finish")).toBe(0);
        const donePromise = state.activeChat!.donePromise;
        // Upstream reaches EOF FIRST so the EOF settlement waiter is actively installed.
        staged.releaseFirstEof();
        await res.finishListenerInstalled;
        expect(res.listenerCount("finish")).toBe(1);
        expect(endEvents).toHaveLength(0);
        // Destroy response AFTER the EOF waiter is installed and notify settlement.
        res.destroyed = true;
        if (trigger === "error") {
          res.emit("error", new Error("EPIPE"));
        } else {
          res.emit(trigger);
        }
        await donePromise;
        // Late callback or close after settlement must remain a no-op.
        res.callbacks.forEach((cb) => {
          cb(new Error("EPIPE"));
        });
        res.emit("close");
        expect(endEvents).toHaveLength(1);
        expect(endEvents[0]?.statusCode).toBe(200);
        expect(endEvents[0]?.interrupted).toBe(true);
        expect(endEvents[0]?.drained).toBe(true);
        expect(endEvents[0]?.error).toBe(true);
      } finally {
        staged.releaseFirstEof();
        await staged.upstream.close();
      }
    }
  });

  it("recognizes line-initial UTF-8 BOM per line and handles large LF-only chunks (R3, N2)", async () => {
    // 1. Single BOM on a later SSE line matches OpenAI 7.59.0 LineDecoder.
    const bomLaterLine = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      ": comment\n\uFEFFdata: [DONE]\n\n",
    ]);
    const bomEndEvents: RelayRequestEndEvent[] = [];
    const bomRelay = await startRelay({
      upstream: bomLaterLine.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        bomEndEvents.push(event);
      },
    });
    try {
      const res1 = await fetch(`${bomRelay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await bomLaterLine.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${bomRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      bomLaterLine.releaseFirstEof();
      const res2 = await secondPromise;
      expect(res2.status).toBe(200);
      expect(bomEndEvents[0]?.interrupted).toBe(false);
      expect(bomEndEvents[0]?.drained).toBe(false);
      expect(bomEndEvents[0]?.error).toBe(false);
    } finally {
      bomLaterLine.releaseFirstEof();
      await bomRelay.close();
      await bomLaterLine.upstream.close();
    }

    // 2. Double BOM on a later line is NOT stripped twice (still rejects follow-up with 409).
    const doubleBom = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      ": comment\n\uFEFF\uFEFFdata: [DONE]\n\n",
    ]);
    const doubleBomRelay = await startRelay({
      upstream: doubleBom.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const res1 = await fetch(
        `${doubleBomRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      await doubleBom.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]");
      const followUp = await fetch(
        `${doubleBomRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      expect(followUp.status).toBe(409);
      doubleBom.releaseFirstEof();
      await doubleBomRelay.drain();
    } finally {
      doubleBom.releaseFirstEof();
      await doubleBomRelay.close();
      await doubleBom.upstream.close();
    }

    // 3. Large LF-only chunk with thousands of short comment lines before [DONE].
    const manyLinesChunk = `${": c\n".repeat(5_000)}data: [DONE]\n\n`;
    const lfStress = await _startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
      manyLinesChunk,
    ]);
    const lfEvents: RelayRequestEndEvent[] = [];
    const lfRelay = await startRelay({
      upstream: lfStress.upstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
      onRequestEnd: (event) => {
        lfEvents.push(event);
      },
    });
    try {
      const res1 = await fetch(`${lfRelay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      await lfStress.firstFlushed;
      await _readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${lfRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _buildFollowUpBody(),
        },
      );
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      lfStress.releaseFirstEof();
      const res2 = await secondPromise;
      expect(res2.status).toBe(200);
      expect(lfEvents[0]?.interrupted).toBe(false);
    } finally {
      lfStress.releaseFirstEof();
      await lfRelay.close();
      await lfStress.upstream.close();
    }
  });
});
