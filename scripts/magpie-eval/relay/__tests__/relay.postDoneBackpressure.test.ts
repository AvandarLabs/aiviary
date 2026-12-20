import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleChatRequest } from "../chatStream/chatStream.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import type { RelayState } from "../relayTypes.ts";
import { getLocalUpstreamFromUrl } from "../upstream.ts";
import {
  buildFollowUpBody,
  startPostDoneHoldUpstream,
} from "./relayPostDoneTestHelpers.ts";
import { createBareProbeFixture } from "./relayTestHelpers.ts";
import type { BareProbeFixture } from "./relayTestHelpers.ts";

describe("Relay post-[DONE] backpressure errors and wake callback cleanup", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it("does not exempt a backpressured or errored terminal [DONE] write (I1)", async () => {
    const staged = await startPostDoneHoldUpstream([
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
      const req = Readable.from([bodyBuffer]);
      const res = new ControlledResponse(false, false);
      await handleChatRequest(state, req, res);
      await staged.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      // Backpressured write queued [DONE] without draining: must NOT be
      // delivered.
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

    // Also verify a downstream write error AFTER [DONE] flushes is still an
    // error,
    // while a clean drain followed by close IS exempt.
    const stagedCleanDrain = await startPostDoneHoldUpstream([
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
      ]);
      const res = new ControlledResponse(false, false);
      await handleChatRequest(drainState, req, res);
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

    // Even after [DONE] flushes, an explicit downstream write error is NOT
    // exempt.
    const stagedPostFlushErr = await startPostDoneHoldUpstream([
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
      ]);
      const res = new ControlledResponse(true, true);
      await handleChatRequest(postErrState, req, res);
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
    const staged = await startPostDoneHoldUpstream([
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
      ]);
      const res1 = new WaiterResponse();
      await handleChatRequest(state, req1, res1);
      await staged.firstFlushed;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });
      expect(state.activeChat?.doneSentinelDelivered).toBe(true);
      expect(state.activeChat?.onSettledWake).toBeUndefined();

      // Three sequential waiters that disconnect or time out must each release
      // the slot.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const waiterReq = Readable.from([
          Buffer.from(buildFollowUpBody(), "utf8"),
        ]);
        const waiterRes = new WaiterResponse();
        const waitPromise = handleChatRequest(state, waiterReq, waiterRes);
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 5);
        });
        expect(state.activeChat?.onSettledWake).toBeTypeOf("function");
        if (attempt < 2) {
          waiterRes.destroyed = true;
          waiterRes.emit("close");
        }
        await waitPromise;
        if (attempt === 2) {
          expect(waiterRes.statusCode).toBe(409);
        }
        expect(state.activeChat?.onSettledWake).toBeUndefined();
        expect(state.pendingPostDoneWaiter).toBeUndefined();
      }
      // After earlier waiters disconnect or time out, a fresh follow-up still
      // serializes and succeeds with HTTP 200 once upstream EOF arrives.
      const finalReq = Readable.from([
        Buffer.from(buildFollowUpBody(), "utf8"),
      ]);
      const finalRes = new WaiterResponse();
      const finalWait = handleChatRequest(state, finalReq, finalRes);
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 5);
      });
      staged.releaseFirstEof();
      await finalWait;
      await state.activeChat?.donePromise;
      expect(finalRes.statusCode).toBe(200);
    } finally {
      staged.releaseFirstEof();
      await staged.upstream.close();
    }
  });
});
