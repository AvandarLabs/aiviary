import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import { calibrate, loadCalibrationManifest } from "../calibration.ts";
import type { DefaultProbeExecOptions } from "../calibration.ts";
import {
  closeLocalServer,
  createProbeFixtureBodies,
  createTestCampaign,
  createValidL2Controls,
  listenLocalServer,
  REPO_ROOT,
} from "./calibrationTestHelpers.ts";
import type { ProbeFixtureBodies } from "./calibrationTestHelpers.ts";

/** Extracts the `<cwd>...</cwd>` block from a raw chat completion JSON body. */
function _extractCwdBlock(rawBody: string): string {
  const parsed = JSON.parse(rawBody) as {
    messages: Array<{
      role: string;
      content: string | Array<{ text?: string }>;
    }>;
  };
  const rawContent = parsed.messages[0]?.content;
  const systemText =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .map((part) => {
              return part.text ?? "";
            })
            .join("")
        : "";
  return /<cwd>\n[\s\S]*?\n<\/cwd>/.exec(systemText)?.[0] ?? "";
}

/** Formats one SSE chat response with `promptTokens` usage. */
function _formatCalibrationSse(promptTokens: number): string {
  return [
    'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    `data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":1,"total_tokens":${promptTokens + 1}}}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

/** Creates a fake Ollama server recording raw chat bodies and tags hits. */
function _createFakeCalibrationUpstream(tokenCounts: readonly number[]): {
  server: Server;
  getState: () => {
    chatIndex: number;
    tagsHits: number;
    rawChatBodies: string[];
  };
} {
  let chatIndex = 0;
  let tagsHits = 0;
  const rawChatBodies: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (req.url === "/api/tags") {
        tagsHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                model: "inkling-2-mini-128k:latest",
              },
            ],
          }),
        );
        return;
      }
      rawChatBodies.push(Buffer.concat(chunks).toString("utf8"));
      const promptTokens = tokenCounts[chatIndex++] ?? 30;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(_formatCalibrationSse(promptTokens));
    });
  });
  return {
    server,
    getState: () => {
      return { chatIndex, tagsHits, rawChatBodies };
    },
  };
}

/** Sends a follow-up chat turn that must not overwrite the initial body. */
async function _sendFollowUpChat(relayUrl: URL): Promise<void> {
  const followUp = await fetch(`${relayUrl.origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: "Follow-up prompt must not overwrite initial body.",
        },
      ],
    }),
  });
  expect(followUp.status).toBe(200);
  await followUp.text();
}

/** Sends one stubbed probe request (plus follow-up on bare) through relay. */
async function _execStubbedProbe(
  fixtures: Readonly<ProbeFixtureBodies>,
  options: Readonly<DefaultProbeExecOptions>,
): Promise<{ exitCode: number; stdoutLines: string[] }> {
  const { probe, relayUrl } = options;
  const bodyObject =
    probe.label === "vcc"
      ? fixtures.vccOnlyRequest
      : probe.label === "addendum" || probe.label === "unmodified-legacy"
        ? fixtures.legacyRequest
        : fixtures.bareRequest;
  const response = await fetch(`${relayUrl.origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(bodyObject),
  });
  expect(response.status).toBe(200);
  await response.text();
  if (probe.label === "bare") {
    await _sendFollowUpChat(relayUrl);
  }
  return {
    exitCode: 0,
    stdoutLines: [
      JSON.stringify({ type: "agent_start" }),
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({ type: "agent_settled", aborted: false }),
    ],
  };
}

describe("calibration default probe runner", () => {
  let fixtures: ProbeFixtureBodies;

  beforeAll(async () => {
    fixtures = await createProbeFixtureBodies("magpie-cal-runner-");
  }, 45_000);

  afterAll(async () => {
    if (fixtures?.probeRoot) {
      await rm(fixtures.probeRoot, { recursive: true, force: true });
    }
  });

  it("wires default calibrate(out) runner through startRelay and createMeter", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const { server, getState } = _createFakeCalibrationUpstream([
      20, 99, 20, 20, 21, 20, 21, 25, 30, 30,
    ]);
    const upstreamUrl = await listenLocalServer(server);
    const defaultOut = join(fixtures.probeRoot, "campaign-default-runner");
    await saveEvidence({
      out: defaultOut,
      kind: "campaign",
      value: createTestCampaign(manifest.commonId),
    });
    try {
      const resources = await calibrate(defaultOut, {
        root: REPO_ROOT,
        lockPath: join(fixtures.probeRoot, "cal-default-runner.lock"),
        upstream: upstreamUrl,
        l2Controls: createValidL2Controls(),
        execProbe: (options) => {
          return _execStubbedProbe(fixtures, options);
        },
      });
      expect(resources).toHaveLength(8);
      expect(getState().chatIndex).toBe(10);
      const deltas = resources.slice(1).map((resource) => {
        return resource.signedCalibrationDeltas.serverTokens.status ===
          "observed"
          ? resource.signedCalibrationDeltas.serverTokens.value
          : -999;
      });
      expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);
      const beforeProbeDirs = new Set(
        (await readdir(tmpdir())).filter((entry) => {
          return entry.startsWith("magpie-cal-probe-");
        }),
      );
      await expect(
        calibrate(defaultOut, {
          root: REPO_ROOT,
          lockPath: join(fixtures.probeRoot, "cal-default-runner-fail.lock"),
          upstream: new URL("http://8.8.8.8:11434"),
          l2Controls: createValidL2Controls(),
        }),
      ).rejects.toThrow(/non-local/i);
      const leaked = (await readdir(tmpdir())).filter((entry) => {
        return (
          entry.startsWith("magpie-cal-probe-") && !beforeProbeDirs.has(entry)
        );
      });
      expect(leaked).toEqual([]);
    } finally {
      await closeLocalServer(server);
    }
  }, 30_000);

  it("runs real default calibrate(out) end-to-end against local fake Ollama", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const { server, getState } = _createFakeCalibrationUpstream([
      20, 20, 20, 21, 20, 21, 25, 30, 30,
    ]);
    const upstreamUrl = await listenLocalServer(server);
    const realOut = join(fixtures.probeRoot, "campaign-real-default");
    await saveEvidence({
      out: realOut,
      kind: "campaign",
      value: createTestCampaign(manifest.commonId),
    });
    try {
      const resources = await calibrate(realOut, {
        root: REPO_ROOT,
        lockPath: join(fixtures.probeRoot, "cal-real-e2e.lock"),
        upstream: upstreamUrl,
        l2Controls: createValidL2Controls(),
      });
      const state = getState();
      expect(resources).toHaveLength(8);
      expect(state.chatIndex).toBe(9);
      expect(state.rawChatBodies).toHaveLength(9);
      const cwdBlocks = state.rawChatBodies.map(_extractCwdBlock);
      expect(cwdBlocks[0]).toMatch(/<cwd>\n[\s\S]*\/app\n<\/cwd>/);
      expect(new Set(cwdBlocks).size).toBe(1);
      expect(state.rawChatBodies[7]).toBe(state.rawChatBodies[8]);
      expect(state.tagsHits).toBeGreaterThanOrEqual(1);
      const deltas = resources.slice(1).map((resource) => {
        return resource.signedCalibrationDeltas.serverTokens.status ===
          "observed"
          ? resource.signedCalibrationDeltas.serverTokens.value
          : -999;
      });
      expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);
      const persisted = await readEvidence(realOut);
      expect(persisted.resources).toEqual(resources);
      expect(persisted.campaign.gates.L2).toBe("passed");
    } finally {
      await closeLocalServer(server);
    }
  }, 60_000);
});
