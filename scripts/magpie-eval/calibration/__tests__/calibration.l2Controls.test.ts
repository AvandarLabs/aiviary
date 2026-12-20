import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  runLiveL2Controls,
  verifyL2Controls,
} from "../calibration.ts";
import {
  closeLocalServer,
  createValidL2Controls,
  DIG_A,
  listenLocalServer,
  REPO_ROOT,
  sendMockSse,
} from "./calibrationTestHelpers.ts";

/** Builds an assistant tool-call delta for mock SSE responses. */
function _buildToolCallDelta(
  id: string,
  name: string,
  argumentsObject: Record<string, unknown>,
): Record<string, unknown> {
  return {
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(argumentsObject) },
      },
    ],
  };
}

/** Handles chat completions for live L2 edit and vcc_recall control probes. */
function _handleLiveControlChat(
  rawBody: string,
  response: ServerResponse,
): void {
  const body = JSON.parse(rawBody) as {
    messages: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function?: { name?: string } }>;
  };
  const hasVcc = (body.tools ?? []).some((tool) => {
    return tool.function?.name === "vcc_recall";
  });
  const toolResults = body.messages.filter((message) => {
    return message.role === "tool";
  }).length;
  if (toolResults === 0) {
    const delta = _buildToolCallDelta("call_edit_1", "edit", {
      path: "note.txt",
      edits: [{ oldText: "STATUS=PENDING", newText: "STATUS=DONE" }],
    });
    sendMockSse(response, delta, "tool_calls", 40, 15);
    return;
  }
  if (hasVcc && toolResults === 1) {
    const delta = _buildToolCallDelta("call_recall_1", "vcc_recall", {
      mode: "touched",
    });
    sendMockSse(response, delta, "tool_calls", 55, 12);
    return;
  }
  sendMockSse(response, { role: "assistant", content: "OK" }, "stop", 70, 4);
}

/** Writes JSON `/api/tags` or `/api/ps` response for live control server. */
function _writeLiveControlModelEndpoint(
  url: string | undefined,
  psContextLength: number,
  response: ServerResponse,
): boolean {
  const digest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
  if (url === "/api/tags") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: [{ name: "inkling-2-mini-128k:latest", digest }],
      }),
    );
    return true;
  }
  if (url === "/api/ps") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: [
          {
            name: "inkling-2-mini-128k:latest",
            digest,
            context_length: psContextLength,
          },
        ],
      }),
    );
    return true;
  }
  return false;
}

/** Creates a mock local Ollama server for live L2 control tests. */
function _createLiveControlServer(): {
  server: Server;
  setContextLength: (length: number) => void;
  getChatCount: () => number;
} {
  let psContextLength: number = EXPECTED_ACTIVE_CONTEXT;
  let chatRequestCount = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (_writeLiveControlModelEndpoint(req.url, psContextLength, res)) {
        return;
      }
      chatRequestCount += 1;
      _handleLiveControlChat(Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  return {
    server,
    setContextLength: (length) => {
      psContextLength = length;
    },
    getChatCount: () => {
      return chatRequestCount;
    },
  };
}

describe("L2 control verification", () => {
  it("validates L2 controls including digest, context, edits, and recall", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const valid = createValidL2Controls();
    expect(() => {
      verifyL2Controls(valid, manifest);
    }).not.toThrow();

    expect(() => {
      verifyL2Controls({ ...valid, modelDigest: DIG_A }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, activeContext: 32768 }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, localRoutesOnly: false }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls(
        { ...valid, bareEditToolCall: { editEvents: 0, callStarts: 1 } },
        manifest,
      );
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, legacyRecallVerified: false }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, legacySessionOnDisk: false }, manifest);
    }).toThrow();
  }, 30_000);

  it("executes live L2 controls end-to-end with edit and vcc_recall", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const { server, setContextLength, getChatCount } =
      _createLiveControlServer();
    const upstreamUrl = await listenLocalServer(server);
    try {
      const observed = await runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      });
      expect(observed.localRoutesOnly).toBe(true);
      expect(observed.modelDigest).toBe(EXPECTED_MODEL_DIGEST);
      expect(observed.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
      expect(observed.bareEditToolCall.editEvents).toBeGreaterThanOrEqual(1);
      expect(observed.bareEditToolCall.callStarts).toBeGreaterThanOrEqual(1);
      expect(observed.legacyEditToolCall.editEvents).toBeGreaterThanOrEqual(1);
      expect(observed.legacyEditToolCall.callStarts).toBeGreaterThanOrEqual(2);
      expect(observed.legacySessionOnDisk).toBe(true);
      expect(observed.legacyRecallVerified).toBe(true);
      expect(() => {
        verifyL2Controls(observed, manifest);
      }).not.toThrow();

      const chatBeforeBadContext = getChatCount();
      setContextLength(32768);
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: upstreamUrl,
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/active context/i);
      expect(getChatCount()).toBe(chatBeforeBadContext);
    } finally {
      await closeLocalServer(server);
    }
  }, 60_000);
});
