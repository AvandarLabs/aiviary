import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeter } from "../../meter/meter.ts";
import { startLoopbackForwarder } from "../forwarder.ts";
import { startRelay } from "../relay.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import {
  buildFollowUpBody,
  readUntilAndCancel,
  recordTwoCleanPiTurns,
  startPostDoneHoldUpstream,
} from "./relayPostDoneTestHelpers.ts";
import { createBareProbeFixture } from "./relayTestHelpers.ts";
import type { BareProbeFixture } from "./relayTestHelpers.ts";

describe("Relay post-[DONE] EOF serialization and cutDelivery semantics", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it("serializes a follow-up turn arriving after [DONE] before upstream EOF", async () => {
    const staged = await startPostDoneHoldUpstream([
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
      const firstText = await readUntilAndCancel(firstRes, "[DONE]");
      expect(firstText).toContain("[DONE]");

      // Follow-up arrives immediately while upstream Request 1 still holds EOF.
      const secondPromise = fetch(
        `${forwarder.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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
          body: buildFollowUpBody(),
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

      recordTwoCleanPiTurns(meter);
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
    const staged = await startPostDoneHoldUpstream([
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
          body: buildFollowUpBody(),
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
    const staged = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(firstRes, "[DONE]");

      const waitingSecond = fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: buildFollowUpBody(),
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
    const staged = await startPostDoneHoldUpstream([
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
        body: buildFollowUpBody(),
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
});
