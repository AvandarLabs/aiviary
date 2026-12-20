import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getCampaignCleanInputHashesFromRoot,
  getCampaignSourceHashesFromRoot,
} from "../../campaign/recovery.ts";
import { parseEvalArgs, parseEvalEnv, runEval } from "../../cli/cli.ts";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import {
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  runLiveL2Controls,
  verifyL2Controls,
} from "../calibration.ts";
import {
  closeLocalServer,
  createTestCampaign,
  listenLocalServer,
  REPO_ROOT,
  sendMockSse,
} from "./calibrationTestHelpers.ts";

type ColdServerState = {
  isLoaded: boolean;
  tagsDigest: string;
  psDigest: string;
  psContextLength: number;
  stayColdAfterChat: boolean;
  coldPsChecksBeforeChat: number;
  chatRequestCount: number;
};

/** Builds an assistant tool-call delta for cold-start mock responses. */
function _buildColdToolCallDelta(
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

/** Handles chat completions for cold-start calibration and L2 probes. */
function _handleColdChatRequest(
  rawBody: string,
  response: ServerResponse,
): void {
  const body = JSON.parse(rawBody) as {
    messages: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function?: { name?: string } }>;
  };
  const userMessage = JSON.stringify(body.messages[1]?.content ?? "");
  const hasVcc = (body.tools ?? []).some((tool) => {
    return tool.function?.name === "vcc_recall";
  });
  const toolResults = body.messages.filter((message) => {
    return message.role === "tool";
  }).length;
  if (!userMessage.includes("note.txt")) {
    const systemMessage = JSON.stringify(body.messages[0]?.content ?? "");
    const tokens = hasVcc
      ? systemMessage.includes("<addendum>")
        ? 30
        : 25
      : 20;
    sendMockSse(
      response,
      { role: "assistant", content: "OK" },
      "stop",
      tokens,
      1,
    );
    return;
  }
  if (toolResults === 0) {
    const delta = _buildColdToolCallDelta("call_edit_cold", "edit", {
      path: "note.txt",
      edits: [{ oldText: "STATUS=PENDING", newText: "STATUS=DONE" }],
    });
    sendMockSse(response, delta, "tool_calls", 40, 15);
    return;
  }
  if (hasVcc && toolResults === 1) {
    const delta = _buildColdToolCallDelta("call_recall_cold", "vcc_recall", {
      mode: "touched",
    });
    sendMockSse(response, delta, "tool_calls", 55, 12);
    return;
  }
  sendMockSse(response, { role: "assistant", content: "OK" }, "stop", 70, 4);
}

/** Handles `/api/tags` and `/api/ps` for the cold Ollama mock server. */
function _writeColdModelEndpoint(
  url: string | undefined,
  state: ColdServerState,
  response: ServerResponse,
): boolean {
  if (url === "/api/tags") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: [
          { name: "inkling-2-mini-128k:latest", digest: state.tagsDigest },
        ],
      }),
    );
    return true;
  }
  if (url === "/api/ps") {
    if (!state.isLoaded && state.chatRequestCount === 0) {
      state.coldPsChecksBeforeChat += 1;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        models: state.isLoaded
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: state.psDigest,
                context_length: state.psContextLength,
              },
            ]
          : [],
      }),
    );
    return true;
  }
  return false;
}

/** Creates a stateful fake Ollama server simulating cold-start residency. */
function _createColdOllamaServer(): {
  server: Server;
  state: ColdServerState;
} {
  const defaultDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
  const state: ColdServerState = {
    isLoaded: false,
    tagsDigest: defaultDigest,
    psDigest: defaultDigest,
    psContextLength: EXPECTED_ACTIVE_CONTEXT,
    stayColdAfterChat: false,
    coldPsChecksBeforeChat: 0,
    chatRequestCount: 0,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (_writeColdModelEndpoint(req.url, state, res)) {
        return;
      }
      state.chatRequestCount += 1;
      if (!state.stayColdAfterChat) {
        state.isLoaded = true;
      }
      _handleColdChatRequest(Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  return { server, state };
}

describe("cold Ollama residency enforcement", () => {
  let tempRoot = "";
  let server: Server;
  let state: ColdServerState;
  let upstreamUrl: URL;

  beforeAll(async () => {
    tempRoot = await realpath(await mkdtemp(join(tmpdir(), "magpie-cold-")));
    const created = _createColdOllamaServer();
    server = created.server;
    state = created.state;
    upstreamUrl = await listenLocalServer(server);
  });

  afterAll(async () => {
    await closeLocalServer(server);
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("allows cold /api/ps before probes and rejects mismatched post-probe residency", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const defaultDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
    const observed = await runLiveL2Controls({
      root: REPO_ROOT,
      upstream: upstreamUrl,
      path: process.env["PATH"],
    });
    expect(state.coldPsChecksBeforeChat).toBeGreaterThanOrEqual(1);
    expect(state.isLoaded).toBe(true);
    expect(observed.modelDigest).toBe(EXPECTED_MODEL_DIGEST);
    expect(observed.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
    expect(() => {
      verifyL2Controls(observed, manifest);
    }).not.toThrow();

    state.isLoaded = false;
    state.tagsDigest = "f".repeat(64);
    const chatsBeforeBadTags = state.chatRequestCount;
    await expect(
      runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      }),
    ).rejects.toThrow(/digest/i);
    expect(state.chatRequestCount).toBe(chatsBeforeBadTags);
    state.tagsDigest = defaultDigest;

    state.isLoaded = false;
    state.psContextLength = 32768;
    await expect(
      runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      }),
    ).rejects.toThrow(/active context/i);
    state.psContextLength = EXPECTED_ACTIVE_CONTEXT;

    state.isLoaded = false;
    state.psDigest = "e".repeat(64);
    await expect(
      runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      }),
    ).rejects.toThrow(/digest/i);
    state.psDigest = defaultDigest;

    state.isLoaded = false;
    state.stayColdAfterChat = true;
    await expect(
      runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      }),
    ).rejects.toThrow(/not loaded|\/api\/ps/i);
  }, 60_000);

  it("enforces cold Ollama residency through CLI runEval calibrate", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const defaultDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
    state.stayColdAfterChat = false;
    state.isLoaded = false;
    state.psContextLength = EXPECTED_ACTIVE_CONTEXT;
    state.psDigest = defaultDigest;
    state.tagsDigest = defaultDigest;
    state.coldPsChecksBeforeChat = 0;
    state.chatRequestCount = 0;
    const [cleanInputHashes, sourceHashes] = await Promise.all([
      getCampaignCleanInputHashesFromRoot(REPO_ROOT),
      getCampaignSourceHashesFromRoot(REPO_ROOT),
    ]);
    const baseCampaign = {
      ...createTestCampaign(manifest.commonId),
      cleanInputHashes,
      sourceHashes,
    };
    const coldCliOut = join(tempRoot, "campaign-cli-cold-ok");
    await saveEvidence({
      out: coldCliOut,
      kind: "campaign",
      value: baseCampaign,
    });
    const coldEnv = parseEvalEnv({
      MAGPIE_OLLAMA_UPSTREAM: upstreamUrl.origin,
      PATH: process.env["PATH"],
    });
    const cliOkStderr: string[] = [];
    const cliOkCode = await runEval(
      parseEvalArgs(["calibrate", "--out", coldCliOut]),
      {
        repoRoot: REPO_ROOT,
        lockPath: join(tempRoot, "cal-cold-ok.lock"),
        env: coldEnv,
        isInteractive: false,
        verifyRepoBaseline: async () => {
          return { commonId: manifest.commonId };
        },
        writeStdout: () => {},
        writeStderr: (text) => {
          cliOkStderr.push(text);
        },
      },
    );
    expect(cliOkCode, cliOkStderr.join("")).toBe(0);
    expect(state.coldPsChecksBeforeChat).toBeGreaterThanOrEqual(1);
    expect(state.isLoaded).toBe(true);
    const afterCliOk = await readEvidence(coldCliOut);
    expect(afterCliOk.campaign.gates.L2).toBe("passed");
    expect(afterCliOk.campaign.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);

    const coldCliBadOut = join(tempRoot, "campaign-cli-cold-bad");
    await saveEvidence({
      out: coldCliBadOut,
      kind: "campaign",
      value: baseCampaign,
    });
    state.isLoaded = false;
    state.psContextLength = 32768;
    const cliBadStderr: string[] = [];
    const cliBadCode = await runEval(
      parseEvalArgs(["calibrate", "--out", coldCliBadOut]),
      {
        repoRoot: REPO_ROOT,
        lockPath: join(tempRoot, "cal-cold-bad.lock"),
        env: coldEnv,
        isInteractive: false,
        verifyRepoBaseline: async () => {
          return { commonId: manifest.commonId };
        },
        writeStdout: () => {},
        writeStderr: (text) => {
          cliBadStderr.push(text);
        },
      },
    );
    expect(cliBadCode).toBe(1);
    expect(cliBadStderr.join("")).toMatch(/active context/i);
    expect((await readEvidence(coldCliBadOut)).campaign.gates.L2).toBe(
      "pending",
    );
  }, 90_000);
});
