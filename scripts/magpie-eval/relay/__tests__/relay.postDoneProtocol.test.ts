import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRelay } from "../relay.ts";
import type { RelayRequestEndEvent } from "../relay.ts";
import {
  buildFollowUpBody,
  readUntilAndCancel,
  startPostDoneHoldUpstream,
} from "./relayPostDoneTestHelpers.ts";
import { createBareProbeFixture } from "./relayTestHelpers.ts";
import type { BareProbeFixture } from "./relayTestHelpers.ts";

describe("Relay SSE [DONE] protocol framing, BOM handling, and large chunks", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it("matches OpenAI 7.59.0 exact [DONE] payload and CR/CRLF line endings (I2)", async () => {
    // 1. Trailing whitespace after [DONE] must NOT be treated as terminal.
    const trailingSpace = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE] ");
      const followUp = await fetch(
        `${trailingRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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
    const bareCr = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${crRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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

    // 3. Split single CRLF (`data: [DONE]\r`, `\n`) without blank line is NOT
    // yet terminal.
    const splitSingleCrlf = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]\r\n");
      const followUp = await fetch(
        `${splitRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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

    // 4. Split CRLF blank line (`["data: [DONE]\r", "\n\r", "\n"]`) IS
    // terminal.
    const splitDoubleCrlf = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${splitDoneRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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

  it("treats a single line-initial UTF-8 BOM before [DONE] as terminal while rejecting double BOM with 409 (R3)", async () => {
    // 1. Single BOM on a later SSE line matches OpenAI 7.59.0 LineDecoder.
    const bomLaterLine = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${bomRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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

    // 2. Double BOM on a later line is NOT stripped twice (still rejects
    // follow-up with 409).
    const doubleBom = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]");
      const followUp = await fetch(
        `${doubleBomRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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
  });

  it("serializes a follow-up turn with 200 after a 5,000-line LF-only comment chunk precedes [DONE] (N2)", async () => {
    // 3. Large LF-only chunk with thousands of short comment lines before
    // [DONE].
    const manyLinesChunk = `${": c\n".repeat(5_000)}data: [DONE]\n\n`;
    const lfStress = await startPostDoneHoldUpstream([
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
      await readUntilAndCancel(res1, "[DONE]");
      const secondPromise = fetch(
        `${lfRelay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: buildFollowUpBody(),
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
