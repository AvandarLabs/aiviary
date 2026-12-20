import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleChatRequest } from "../chatStream/chatStream.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import {
  createRelayTestState,
  startPostDoneHoldUpstream,
  startTrailingCommentUpstream,
} from "./relayPostDoneTestHelpers.ts";
import { createBareProbeFixture } from "./relayTestHelpers.ts";
import type { BareProbeFixture } from "./relayTestHelpers.ts";

describe("Relay downstream flush waiting and post-sentinel close classification", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture?.cleanup();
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
      const staged = await startPostDoneHoldUpstream([
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
      ]);
      const endEvents: RelayRequestEndEvent[] = [];
      const state = await createRelayTestState({
        upstreamUrl: staged.upstream.url,
        endEvents,
        drainTimeoutMs: options.drainTimeoutMs,
      });
      const res = new HeldCallbackResponse();
      try {
        const req = Readable.from([
          Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
        ]);
        await handleChatRequest(state, req, res);
        await staged.firstFlushed;
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 25);
        });
        expect(res.callbacks.length).toBeGreaterThanOrEqual(1);
        const donePromise = state.activeChat!.donePromise;
        // Upstream reaches EOF while the terminal write callback is still
        // pending.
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

    // 3. Downstream closes AFTER upstream EOF (and response.end()) without
    // completing write.
    const closedAfterEof = await runHeldScenario({
      afterEof: (res) => {
        res.emit("close");
      },
    });
    expect(closedAfterEof.endEvents).toHaveLength(1);
    expect(closedAfterEof.endEvents[0]?.interrupted).toBe(true);
    expect(closedAfterEof.endEvents[0]?.drained).toBe(true);
    expect(closedAfterEof.endEvents[0]?.error).toBe(true);

    // 4. Held write callback never fires -> bounded close destroys response and
    // records failure.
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

    // 1. Response destroyed before close & EOF while terminal [DONE] write is
    // unconfirmed.
    const destroyedStaged = await startPostDoneHoldUpstream([
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
    ]);
    const destroyedEvents: RelayRequestEndEvent[] = [];
    try {
      const state = await createRelayTestState({
        upstreamUrl: destroyedStaged.upstream.url,
        endEvents: destroyedEvents,
      });
      const res = new MultiWriteControlledResponse(false);
      const req = Readable.from([
        Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      ]);
      await handleChatRequest(state, req, res);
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
      const { upstream, commentFlushed, releaseEof } =
        await startTrailingCommentUpstream();
      const events: RelayRequestEndEvent[] = [];
      try {
        const state = await createRelayTestState({
          upstreamUrl: upstream.url,
          endEvents: events,
          drainTimeoutMs: options.drainTimeoutMs,
        });
        const res = new MultiWriteControlledResponse(true);
        const req = Readable.from([
          Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
        ]);
        await handleChatRequest(state, req, res);
        await commentFlushed;
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 25);
        });
        expect(res.callbacks.length).toBeGreaterThanOrEqual(2);
        expect(state.activeChat?.doneSentinelDelivered).toBe(true);
        const donePromise = state.activeChat!.donePromise;
        if (options.closeBeforeEof === true) {
          res.emit("close");
          releaseEof();
        } else {
          releaseEof();
          await new Promise((resolveWait) => {
            setTimeout(resolveWait, 25);
          });
          expect(events).toHaveLength(0);
          res.emit("close");
        }
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 20);
        });
        expect(events).toHaveLength(0);
        options.afterClose(res);
        await donePromise;
        return events;
      } finally {
        releaseEof();
        await upstream.close();
      }
    };

    // 2a. Post-sentinel trailing comment pending at EOF, close fires BEFORE
    // write error.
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

    // 2b. Same post-sentinel trailing comment, close fires BEFORE upstream EOF,
    // then error.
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

    // 2c. Post-sentinel trailing comment succeeds after close -> clean
    // completion.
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

    // 2d. Post-sentinel trailing comment never settles after close -> bounded
    // timeout failure.
    const closeThenTimeoutEvents = await runPostSentinelCommentScenario({
      drainTimeoutMs: 60,
      afterClose: () => {},
    });
    expect(closeThenTimeoutEvents).toHaveLength(1);
    expect(closeThenTimeoutEvents[0]?.interrupted).toBe(true);
    expect(closeThenTimeoutEvents[0]?.drained).toBe(true);
    expect(closeThenTimeoutEvents[0]?.error).toBe(true);
  });
});
