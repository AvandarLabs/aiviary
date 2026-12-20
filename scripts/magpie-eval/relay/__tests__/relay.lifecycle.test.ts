import { lstat, mkdtemp } from "node:fs/promises";
import { connect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isRecord } from "../../shared/fsNoFollow.ts";
import { startLoopbackForwarder } from "../forwarder.ts";
import { startRelay } from "../relay.ts";
import {
  createBareProbeFixture,
  startFakeUpstream,
} from "./relayTestHelpers.ts";
import type { BareProbeFixture, FakeUpstream } from "./relayTestHelpers.ts";

/** Posts a raw HTTP chat request over TCP and collects response data. */
function _postOverTcpSocket(options: {
  host: string;
  port: number;
  body: Buffer;
  onFirstData?: () => void;
}): Promise<Buffer> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    const socket = connect({ host: options.host, port: options.port });
    socket.on("connect", () => {
      socket.write(
        `POST /v1/chat/completions HTTP/1.1\r\nHost: ${options.host}:${options.port}\r\nContent-Type: application/json\r\nContent-Length: ${options.body.byteLength}\r\nConnection: close\r\n\r\n`,
      );
      socket.write(options.body);
    });
    socket.once("data", () => {
      options.onFirstData?.();
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("close", () => {
      resolvePromise(Buffer.concat(chunks));
    });
    socket.on("error", () => {
      resolvePromise(Buffer.concat(chunks));
    });
  });
}

/** Posts a chat request over a Unix socket with a brief backpressure pause. */
function _postBackpressuredUnix(
  socketPath: string,
  reqBody: Buffer,
): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const socket = connect({ path: socketPath });
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      socket.write(
        `POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${reqBody.byteLength}\r\nConnection: close\r\n\r\n`,
      );
      socket.write(reqBody);
      socket.pause();
      setTimeout(() => {
        socket.resume();
      }, 80);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", reject);
  });
}

/** Starts a fake upstream that sends `early`, pauses, then sends `tail`. */
async function _startTwoStageUpstream(
  early: string,
  tail: string,
): Promise<{
  upstream: FakeUpstream;
  firstSent: Promise<void>;
  release: () => void;
}> {
  let release: (() => void) | undefined;
  let notifyFirst: (() => void) | undefined;
  const firstSent = new Promise<void>((resolvePromise) => {
    notifyFirst = resolvePromise;
  });
  const upstream = await startFakeUpstream(async (_req, _body, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(early);
    notifyFirst?.();
    await new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    response.end(tail);
  });
  return {
    upstream,
    firstSent,
    release: () => {
      release?.();
    },
  };
}

/** Handles one raw TCP connection for the resetting upstream test server. */
function _handleResettingSocket(
  socket: import("node:net").Socket,
  isFirst: boolean,
  onResetReady: Promise<void>,
): void {
  const okBody =
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\ndata: [DONE]\n\n';
  if (isFirst) {
    socket.once("data", () => {
      socket.pause();
      const chunk = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
      const hexLen = Buffer.byteLength(chunk, "utf8").toString(16);
      socket.write(
        `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${hexLen}\r\n${chunk}\r\n`,
      );
      void onResetReady.then(() => {
        socket.resetAndDestroy();
      });
    });
    socket.on("error", () => {});
    return;
  }
  socket.on("data", () => {});
  setTimeout(() => {
    if (!socket.destroyed) {
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(okBody, "utf8")}\r\nConnection: close\r\n\r\n${okBody}`,
      );
    }
  }, 20);
}

/** Starts a raw TCP upstream that resets the first call after sending head. */
async function _startResettingTcpUpstream(
  onResetReady: Promise<void>,
): Promise<{ port: number; close: () => Promise<void> }> {
  let requestCount = 0;
  const server = createNetServer((socket) => {
    requestCount += 1;
    _handleResettingSocket(socket, requestCount === 1, onResetReady);
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address.");
  }
  return {
    port: addr.port,
    close: () => {
      return new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}

describe("Relay socket lifecycle, drain, cutoff, and error recovery", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("rejects shared Unix sockets and fails drain cleanly on timeout", async () => {
    const socketPath = join(
      await mkdtemp(join(fixture.probeRoot, "slot-drain-")),
      "shared.sock",
    );
    const staged = await _startTwoStageUpstream(
      'data: {"choices":[{"delta":{"content":"hang"}}]}\n\n',
      "",
    );
    const firstRelay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      socketPath,
      drainTimeoutMs: 60,
      begin: () => {},
      observe: () => {},
    });
    const forwarder = await startLoopbackForwarder({
      socketPath,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      const dupRelay = startRelay({
        upstream: staged.upstream.url,
        arm: "bare-pi",
        socketPath,
        begin: () => {},
        observe: () => {},
      });
      await expect(dupRelay).rejects.toThrow(/Refusing to reuse/);
      const req = fetch(`${forwarder.url.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      }).catch(() => {});
      await staged.firstSent;
      firstRelay.cutDelivery();
      await req;
      await expect(firstRelay.drain()).rejects.toThrow(/timed out/i);
    } finally {
      staged.release();
      await Promise.all([
        forwarder.close(),
        firstRelay.close(),
        staged.upstream.close(),
      ]);
    }
  });

  it("cuts forwarder delivery while draining late bytes and revoking socket", async () => {
    const socketPath = join(
      await mkdtemp(join(fixture.probeRoot, "slot-sock-")),
      "relay.sock",
    );
    const staged = await _startTwoStageUpstream(
      'data: {"choices":[{"delta":{"content":"early"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"LATE_BYTE_AFTER_CUT"}}],"usage":{"prompt_tokens":10,"completion_tokens":9}}\n\ndata: [DONE]\n\n',
    );
    const observed: Buffer[] = [];
    const relay = await startRelay({
      upstream: staged.upstream.url,
      arm: "bare-pi",
      socketPath,
      begin: () => {},
      observe: (chunk) => {
        return observed.push(Buffer.from(chunk));
      },
    });
    const forwarder = await startLoopbackForwarder({
      socketPath,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      const agentPromise = _postOverTcpSocket({
        host: forwarder.host,
        port: forwarder.port,
        body: Buffer.from(JSON.stringify(fixture.validBareRequest), "utf8"),
      });
      await staged.firstSent;
      await new Promise((r) => {
        return setTimeout(r, 40);
      });
      relay.cutDelivery();
      const agentBytes = await agentPromise;
      staged.release();
      await relay.drain();
      expect(agentBytes.toString("utf8")).not.toContain("LATE_BYTE_AFTER_CUT");
      expect(Buffer.concat(observed).toString("utf8")).toContain(
        "LATE_BYTE_AFTER_CUT",
      );
      await expect(fetch(`${forwarder.url.origin}/api/tags`)).rejects.toThrow();
    } finally {
      staged.release();
      await Promise.all([
        forwarder.close(),
        relay.close(),
        staged.upstream.close(),
      ]);
    }
  });

  it("enforces supervisor-only Unix socket modes 0600 and 0660", async () => {
    const slotDir = await mkdtemp(join(fixture.probeRoot, "slot-perms-"));
    const upstream = await startFakeUpstream((_req, _body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"models":[]}');
    });
    const groupSocket = join(slotDir, "group.sock");
    const badSocket = join(slotDir, "world.sock");
    const groupRelay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      socketPath: groupSocket,
      socketMode: 0o660,
      begin: () => {},
      observe: () => {},
    });
    try {
      const stats = await lstat(groupSocket);
      expect(stats.mode & 0o777).toBe(0o660);
      await expect(
        startRelay({
          upstream: upstream.url,
          arm: "bare-pi",
          socketPath: badSocket,
          // @ts-expect-error testing runtime rejection of disallowed mode 0o666
          socketMode: 0o666,
          begin: () => {},
          observe: () => {},
        }),
      ).rejects.toThrow(/socketMode|permission/i);
    } finally {
      await groupRelay.close();
      await upstream.close();
    }
  });

  it("flushes backpressured SSE responses after upstream end", async () => {
    const slotDir = await mkdtemp(join(fixture.probeRoot, "slot-flush-"));
    const socketPath = join(slotDir, "flush.sock");
    const fullSse = `data: {"choices":[{"delta":{"content":"${"x".repeat(12 * 1024)}"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n`;
    const upstream = await startFakeUpstream((_req, _body, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(fullSse);
    });
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      socketPath,
      begin: () => {},
      observe: () => {},
    });
    try {
      const reqBody = Buffer.from(
        JSON.stringify(fixture.validBareRequest),
        "utf8",
      );
      const received = await _postBackpressuredUnix(socketPath, reqBody);
      expect(received.indexOf("\r\n\r\n")).toBeGreaterThan(0);
      expect(received).toContain("[DONE]");
      expect(received.length).toBeGreaterThan(fullSse.length);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("releases the serial slot when upstream resets after headers sent", async () => {
    let firstClientGotHead: (() => void) | undefined;
    const headPromise = new Promise<void>((resolvePromise) => {
      firstClientGotHead = resolvePromise;
    });
    const rawUpstream = await _startResettingTcpUpstream(headPromise);
    const relay = await startRelay({
      upstream: new URL(`http://127.0.0.1:${rawUpstream.port}`),
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const largeReq = structuredClone(fixture.validBareRequest);
      const messages = largeReq["messages"];
      if (Array.isArray(messages) && isRecord(messages[1])) {
        messages[1]["content"] = "A".repeat(2 * 1024 * 1024);
      }
      await _postOverTcpSocket({
        host: "127.0.0.1",
        port: Number(relay.url!.port),
        body: Buffer.from(JSON.stringify(largeReq), "utf8"),
        onFirstData: () => {
          firstClientGotHead?.();
        },
      });
      const secondRes = await fetch(
        `${relay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      expect(secondRes.status).toBe(200);
      expect(await secondRes.text()).toContain("[DONE]");
    } finally {
      await relay.close();
      await rawUpstream.close();
    }
  });
});
