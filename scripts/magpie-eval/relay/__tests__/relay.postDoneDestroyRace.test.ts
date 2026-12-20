import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleChatRequest } from "../chatStream/chatStream.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import type { RelayState } from "../relayTypes.ts";
import { getLocalUpstreamFromUrl } from "../upstream.ts";
import { startPostDoneHoldUpstream } from "./relayPostDoneTestHelpers.ts";
import { createBareProbeFixture } from "./relayTestHelpers.ts";
import type { BareProbeFixture } from "./relayTestHelpers.ts";

describe("Relay response destruction reconciliation after EOF waiter installation", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture?.cleanup();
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
      const staged = await startPostDoneHoldUpstream([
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
        ]);
        await handleChatRequest(state, req, res);
        await staged.firstFlushed;
        await res.heldWriteInvoked;
        expect(res.callbacks.length).toBeGreaterThanOrEqual(1);
        expect(state.activeChat?.doneSentinelDelivered).toBe(false);
        expect(res.listenerCount("finish")).toBe(0);
        const donePromise = state.activeChat!.donePromise;
        // Upstream reaches EOF FIRST so the EOF settlement waiter is actively
        // installed.
        staged.releaseFirstEof();
        await res.finishListenerInstalled;
        expect(res.listenerCount("finish")).toBe(1);
        expect(endEvents).toHaveLength(0);
        // Destroy response AFTER the EOF waiter is installed and notify
        // settlement.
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
});
