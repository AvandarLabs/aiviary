import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import { startRelay } from "../../relay/relay.ts";
import { createMeter, measureInitial } from "../meter.ts";
import type { Meter } from "../meter.ts";
import { createProbedBareRequest, observedValue } from "./meterTestHelpers.ts";

const EARLY_CHUNK = 'data: {"choices":[{"delta":{"content":"early"}}]}\n\n';
const LATE_CHUNK =
  'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":44,"completion_tokens":17}}\n\ndata: [DONE]\n\n';

/** Starts a local HTTP SSE upstream that pauses between early/late chunks. */
async function _startStagedDrainUpstream(): Promise<{
  port: number;
  firstChunkPromise: Promise<void>;
  releaseTail: () => void;
  close: () => Promise<void>;
}> {
  let releaseTail: (() => void) | undefined;
  let notifyFirst: (() => void) | undefined;
  const firstChunkPromise = new Promise<void>((resolvePromise) => {
    notifyFirst = resolvePromise;
  });
  const server: Server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      request.on("data", () => {});
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(EARLY_CHUNK);
        notifyFirst?.();
        void new Promise<void>((resolvePromise) => {
          releaseTail = resolvePromise;
        }).then(() => {
          response.end(LATE_CHUNK);
        });
      });
    },
  );
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address.");
  }
  const close = (): Promise<void> => {
    return new Promise((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => {
        return resolvePromise();
      });
    });
  };
  return {
    port: addr.port,
    firstChunkPromise,
    releaseTail: () => {
      return releaseTail?.();
    },
    close,
  };
}

/** Starts a bare-pi relay wired to `meter` request lifecycle hooks. */
function _startMeteredRelay(port: number, meter: Meter) {
  return startRelay({
    upstream: new URL(`http://127.0.0.1:${port}`),
    arm: "bare-pi",
    begin: () => {},
    observe: () => {},
    onRequestStart: (event) => {
      return meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      return meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      return meter.onRequestEnd(event);
    },
  });
}

describe("Meter live relay drain and initial request measurement", () => {
  let realBareRequestBytes: Buffer = Buffer.alloc(0);
  let cleanupProbe: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const probed = await createProbedBareRequest();
    realBareRequestBytes = probed.bytes;
    cleanupProbe = probed.cleanup;
  }, 30_000);

  afterAll(async () => {
    await cleanupProbe?.();
  });

  it("captures late usage during drain while freezing deliveredBytes at cut", async () => {
    const upstream = await _startStagedDrainUpstream();
    const meter = createMeter("bare-pi");
    const relay = await _startMeteredRelay(upstream.port, meter);
    try {
      meter.event(JSON.stringify({ type: "agent_start" }));
      meter.event(JSON.stringify({ type: "turn_start" }));
      const clientPromise = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: realBareRequestBytes,
      })
        .then((response) => {
          return response.text();
        })
        .catch(() => {
          return "";
        });
      await upstream.firstChunkPromise;
      await new Promise((r) => {
        return setTimeout(r, 40);
      });
      relay.cutDelivery();
      await clientPromise;
      upstream.releaseTail();
      await relay.drain();
      meter.recordProcessExit({
        exitCode: null,
        signal: "SIGKILL",
        supervisorTimeout: true,
        nativeTimeout: false,
        stopConfirmed: true,
      });
      const execution = EXECUTION_SCHEMA.parse(meter.finish());
      expect(observedValue(execution.deliveredBytes)).toBe(
        Buffer.byteLength(EARLY_CHUNK, "utf8"),
      );
      expect(observedValue(execution.firstPromptTokens)).toBe(44);
      expect(observedValue(execution.outputTokens)).toBe(17);
      expect(observedValue(execution.interruptedRequests)).toBe(1);
      expect(observedValue(execution.drainedRequests)).toBe(1);
      expect(execution.terminalReason).toBe("supervisor_timeout");
      expect(execution.coverage).toBe("complete");
    } finally {
      upstream.releaseTail();
      await relay.close();
      await upstream.close();
    }
  });

  it("measures bare-pi initial tool fingerprints and task bytes", () => {
    const initial = measureInitial(realBareRequestBytes, { arm: "bare-pi" });
    expect(
      initial.toolFingerprints.map((tool) => {
        return tool.name;
      }),
    ).toEqual(["read", "bash", "edit", "write"]);
    expect(initial.taskBytes).toBe(Buffer.byteLength("Reply with OK.", "utf8"));
  });
});
