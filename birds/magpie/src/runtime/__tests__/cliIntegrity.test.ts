import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession/bindSession.ts";
import {
  buildSseChatFrames,
  createCliFixture,
  createSseChatResponse,
  encodeSessionCwd,
  estimateChatPayloadTokens,
  findFinalAssistantMessage,
  parseJsonLines,
  readPersistedSessionRecords,
  startRpcDriver,
  writeReloadProbeExtension,
} from "./cliFixture.ts";
import type {
  CliEndpointResponse,
  CliFixture,
  CliServerHandlers,
  RpcSessionDriver,
  RunCliResult,
} from "./cliFixture.ts";
import {
  createSyntheticAcquirePayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "./observations.ts";

const fixtures: CliFixture[] = [];

type WriteMarkerSseOptions = {
  markerPath: string;
  markerContent: string;
  model?: string;
  text?: string;
  finishReason?: "stop" | "tool_calls" | "length";
  usage?: Readonly<Record<string, unknown>> | null;
  usagePlacement?: "final-frame" | "inline" | "omit";
  choiceUsage?: Readonly<Record<string, unknown>>;
  includeNullIntermediateUsage?: boolean;
};

function _createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
} {
  let resolveDeferred!: (value: TValue) => void;
  const promise = new Promise<TValue>((resolveFn) => {
    resolveDeferred = resolveFn;
  });
  return { promise, resolve: resolveDeferred };
}

async function _buildFixture(
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  fixtures.push(fixture);
  return fixture;
}

function _buildPaddedPrompt(
  options: Readonly<{ sentinel: string; tokenPadding: number }>,
): string {
  const chunk = "alpha beta gamma delta epsilon zeta eta theta ";
  const repeats = Math.ceil((options.tokenPadding * 4) / chunk.length);
  return `Write marker.txt. ${options.sentinel}\n${chunk.repeat(repeats)}\n`;
}

function _createWriteMarkerResponse(
  options: Readonly<WriteMarkerSseOptions>,
): CliEndpointResponse {
  return createSseChatResponse({
    model: options.model,
    text: options.text,
    toolCall: {
      id: "call_write_marker",
      name: "write",
      argumentsJson: JSON.stringify({
        path: options.markerPath,
        content: options.markerContent,
      }),
    },
    finishReason: options.finishReason ?? "tool_calls",
    includeNullIntermediateUsage: options.includeNullIntermediateUsage ?? true,
    choiceUsage: options.choiceUsage,
    usage: options.usage,
    usagePlacement: options.usagePlacement ?? "final-frame",
  });
}

function _createFollowUpTextResponse(
  options: Readonly<{
    body: unknown;
    text: string;
    model?: string;
    finishReason?: "stop" | "length";
  }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    model: options.model,
    text: options.text,
    finishReason: options.finishReason ?? "stop",
    includeNullIntermediateUsage: true,
    usagePlacement: "final-frame",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 4,
      total_tokens: tokens + 4,
    },
  });
}

function _writeStreamingSseHeaders(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
}

function _waitUntilCloseOrRelease(
  options: Readonly<{ response: ServerResponse; release: Promise<void> }>,
): Promise<void> {
  return new Promise<void>((resolveWait) => {
    const onClose = (): void => {
      resolveWait();
    };
    options.response.once("close", onClose);
    void options.release.then(() => {
      options.response.removeListener("close", onClose);
      resolveWait();
    });
  });
}

function _createAbortStageResponse(
  options: Readonly<{
    tokens: number;
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    text: "PARTIAL_ABORT_STREAM",
    finishReason: "stop",
    includeNullIntermediateUsage: true,
    usage: {
      prompt_tokens: options.tokens,
      completion_tokens: 4,
      total_tokens: options.tokens + 4,
    },
  });
  return {
    status: 200,
    stream: async (response) => {
      _writeStreamingSseHeaders(response);
      response.write(frames[0]);
      options.onDeltaSent();
      await _waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    },
  };
}

function _createTruncateStageResponse(
  options: Readonly<{
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    toolCall: {
      id: "call_rpc_write_blocked",
      name: "write",
      argumentsJson: JSON.stringify({
        path: "marker.txt",
        content: "rpc-must-not-write\n",
      }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usage: { prompt_tokens: 1, completion_tokens: 12, total_tokens: 13 },
  });
  return {
    status: 200,
    stream: async (response) => {
      _writeStreamingSseHeaders(response);
      response.write(frames[0]);
      response.write(frames[1]);
      options.onDeltaSent();
      await _waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.write(frames[2]);
        response.end(frames[3]);
      }
    },
  };
}

function _isReadyStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("ready ·");
}

function _isBlockedStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("blocked ·");
}

function _isAgentSettled(event: Readonly<Record<string, unknown>>): boolean {
  return event["type"] === "agent_settled";
}

async function _assertBlockedJsonWriteRun(
  options: Readonly<{
    result: Readonly<RunCliResult>;
    markerPath: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { result, markerPath, expectedStderrFragment } = options;
  expect(result.timedOut).toBe(false);
  await expect(stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(result.chatRequests).toHaveLength(1);
  const events = parseJsonLines(result.stdout);
  expect(
    events.some((event) => {
      return event["type"] === "tool_execution_start";
    }),
  ).toBe(false);
  expect(findFinalAssistantMessage(events)).toMatchObject({
    role: "assistant",
    stopReason: "error",
    content: [],
    errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expectedStderrFragment);
}

async function _withRpcDriver(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
    run: (rpc: RpcSessionDriver) => Promise<void>;
  }>,
): Promise<void> {
  const rpc = await startRpcDriver({
    fixture: options.fixture,
    extraArgs: options.extraArgs,
  });
  let closed = false;
  try {
    await rpc.waitForStatus({ predicate: _isReadyStatus });
    await options.run(rpc);
    await rpc.close();
    closed = true;
  } finally {
    if (!closed) {
      await rpc.close();
    }
  }
}

async function _sendSettledPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    id: string;
    message: string;
  }>,
): Promise<void> {
  const cursor = options.rpc.getEvents().length;
  await options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  await options.rpc.waitForEvent({
    predicate: _isAgentSettled,
    fromIndex: cursor,
  });
}

async function _seedSameDirSession(
  fixture: Readonly<CliFixture>,
): Promise<string> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  await mkdir(sessionDir, { recursive: true });
  const sameDirFile = join(sessionDir, "2026-12-20_same-rpc.jsonl");
  const nowIso = new Date().toISOString();
  const entries = [
    {
      type: "session",
      version: 3,
      id: "same-rpc",
      timestamp: nowIso,
      cwd: realProject,
    },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: nowIso,
      message: { role: "user", content: "seed session", timestamp: 1 },
    },
  ];
  await writeFile(
    sameDirFile,
    `${entries
      .map((entry) => {
        return JSON.stringify(entry);
      })
      .join("\n")}\n`,
    "utf8",
  );
  return sameDirFile;
}

function _createReadSeedSseResponse(
  options: Readonly<{ id: string; body: unknown }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    toolCall: {
      id: options.id,
      name: "read",
      argumentsJson: JSON.stringify({ path: "seed.txt" }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 10,
      total_tokens: tokens + 10,
    },
  });
}

function _hasLeakedToolCall(
  options: Readonly<{
    records: ReadonlyArray<Readonly<Record<string, unknown>>>;
    toolCallId: string;
  }>,
): boolean {
  return options.records.some((entry) => {
    const msg = entry["message"] as Record<string, unknown> | undefined;
    const content = msg?.["content"];
    return (
      Array.isArray(content) &&
      content.some((block) => {
        const item = block as Record<string, unknown>;
        return item["type"] === "toolCall" && item["id"] === options.toolCallId;
      })
    );
  });
}

async function _queueSteerAndFollowUp(
  rpc: Readonly<RpcSessionDriver>,
): Promise<void> {
  const steer = await rpc.sendCommand({
    id: "steer-1",
    type: "steer",
    message: "Queued steer before failure",
  });
  const followUp = await rpc.sendCommand({
    id: "followup-1",
    type: "follow_up",
    message: "Queued follow up before failure",
  });
  expect(steer["success"]).toBe(true);
  expect(followUp["success"]).toBe(true);
}

async function _runQueuedTruncationScenario(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    truncDeltaSent: Promise<void>;
    releaseTrunc: () => void;
  }>,
): Promise<void> {
  const { rpc, truncDeltaSent, releaseTrunc } = options;
  const eventCursor = rpc.getEvents().length;
  const statusCursor = rpc.getStatusHistory().length;
  const promptPromise = rpc.sendCommand({
    id: "p-trunc",
    type: "prompt",
    message: _buildPaddedPrompt({
      sentinel: "RPC_PRIVATE_TRUNC_SENTINEL",
      tokenPadding: 9_000,
    }),
  });
  await truncDeltaSent;
  await _queueSteerAndFollowUp(rpc);
  releaseTrunc();
  await promptPromise;
  await rpc.waitForEvent({
    predicate: _isAgentSettled,
    fromIndex: eventCursor,
  });
  await rpc.waitForStatus({
    predicate: _isBlockedStatus,
    fromIndex: statusCursor,
  });
  const truncEvents = rpc.getEvents().slice(eventCursor);
  expect(
    truncEvents.some((event) => {
      return event["type"] === "tool_execution_start";
    }),
  ).toBe(false);
  expect(findFinalAssistantMessage(truncEvents)).toMatchObject({
    role: "assistant",
    stopReason: "error",
    content: [],
    errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
  });
  expect(rpc.getStderr()).toContain("possible input truncation");
  expect(rpc.getStderr()).not.toContain("RPC_PRIVATE_TRUNC_SENTINEL");
}

async function _assertBlockedPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    id: string;
    message: string;
  }>,
): Promise<void> {
  const reply = await options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  expect(reply).toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
}

async function _assertLatchPersistsAcrossRecoveryOps(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; sameDirFile: string }>,
): Promise<void> {
  const { rpc, sameDirFile } = options;
  await _assertBlockedPrompt({ rpc, id: "after-latch", message: "Blocked" });
  const ops = [
    {
      id: "reselect",
      type: "set_model",
      provider: MAGPIE_MODEL.provider,
      modelId: MAGPIE_MODEL.id,
    },
    { id: "switch", type: "switch_session", sessionPath: sameDirFile },
    { id: "fork", type: "fork", entryId: "m1" },
  ];
  await ops.reduce(async (chain, command) => {
    await chain;
    expect((await rpc.sendCommand(command))["success"]).toBe(true);
  }, Promise.resolve());
  const reloadCursor = rpc.getStatusHistory().length;
  await rpc.sendCommand({
    id: "reload",
    type: "prompt",
    message: "/probe-reload",
  });
  await rpc.waitForStatus({
    predicate: _isBlockedStatus,
    fromIndex: reloadCursor,
  });
  await _assertBlockedPrompt({
    rpc,
    id: "after-reload",
    message: "Still blocked",
  });
  expect(rpc.isAlive()).toBe(true);
}

function _createDelayedRenewResponse(
  options: Readonly<{
    onStart: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  return {
    status: 200,
    stream: async (response) => {
      options.onStart();
      await _waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            createSyntheticAcquirePayload({
              created_at: new Date().toISOString(),
            }),
          ),
        );
      }
    },
  };
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI input integrity and safe message blocking", () => {
  it("positive control: executes a verified write tool call and completes the second chat", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Create marker.txt with hello.\n",
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            const tokens = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "verified-write-ok\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "DONE_SECOND_CHAT",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(await readFile(marker, "utf8")).toBe("verified-write-ok\n");
    const events = parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(true);
    expect(findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
  }, 30_000);

  it("blocks a suspect truncated write tool call before execution in JSON print mode and session history", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const sentinel = "PRIVATE_PROMPT_SENTINEL_TRUNC_8841";
    let observedEstimate = 0;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print"],
      input: _buildPaddedPrompt({ sentinel, tokenPadding: 9_000 }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            observedEstimate = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-be-written\n",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 14,
                total_tokens: 15,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_FOLLOW_UP",
          });
        },
      },
    });

    expect(observedEstimate).toBeGreaterThan(10_000);
    await _assertBlockedJsonWriteRun({
      result,
      markerPath: marker,
      expectedStderrFragment: "possible input truncation",
    });
    const expectedThreshold = Math.max(2048, Math.ceil(observedEstimate * 0.3));
    expect(result.stderr).toContain(`estimate=${observedEstimate}`);
    expect(result.stderr).toContain("raw=1");
    expect(result.stderr).toContain("reconstructed=1");
    expect(result.stderr).toContain("active window=131072");
    expect(result.stderr).toContain(`shortfall=${observedEstimate - 1}`);
    expect(result.stderr).toContain(`threshold=${expectedThreshold}`);
    expect(result.stderr).toContain("shorter fresh session");
    expect(result.stderr).not.toContain(sentinel);

    const records = await readPersistedSessionRecords(fixture);
    const assistantEntries = records.filter((entry) => {
      const msg = entry["message"] as Record<string, unknown> | undefined;
      return entry["type"] === "message" && msg?.["role"] === "assistant";
    });
    expect(assistantEntries).toHaveLength(1);
    expect(assistantEntries[0]?.["message"]).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
  }, 30_000);

  it("blocks a truncated write tool call in text print mode without emitting blocked text", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const sentinel = "PRIVATE_TEXT_MODE_SENTINEL_2029";

    const result = await fixture.runCli({
      args: ["--print", "--no-session"],
      input: _buildPaddedPrompt({ sentinel, tokenPadding: 9_000 }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-text-mode\n",
              text: "UNSAFE_STREAMED_PREFIX",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 16,
                total_tokens: 17,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_TEXT_FOLLOW_UP",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.chatRequests).toHaveLength(1);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("UNSAFE_STREAMED_PREFIX");
    expect(result.stderr).toContain("possible input truncation");
    expect(result.stderr).toContain(BLOCKED_ASSISTANT_ERROR_MESSAGE);
    expect(result.stderr).not.toContain(sentinel);
  }, 30_000);

  it("blocks a write tool call when final usage frame is omitted despite null intermediate usage", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const sentinel = "PRIVATE_MISSING_USAGE_SENTINEL_5512";

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: `Create marker.txt. ${sentinel}\n`,
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-missing-usage\n",
              includeNullIntermediateUsage: true,
              usagePlacement: "omit",
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_MISSING_USAGE",
          });
        },
      },
    });

    await _assertBlockedJsonWriteRun({
      result,
      markerPath: marker,
      expectedStderrFragment: "input unverified",
    });
    expect(result.stderr).toContain("estimate=");
    expect(result.stderr).toContain("active window=131072");
    expect(result.stderr).toContain("threshold=");
    expect(result.stderr).toContain("shorter fresh session");
    expect(result.stderr).not.toContain(sentinel);
  }, 30_000);

  it("blocks a valid write tool call when post-chat /api/ps verification fails", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Write marker.txt.\n",
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            dropResident = true;
            const tokens = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-post-ps-fail\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_POST_PS_FAIL",
          });
        },
      },
    });

    await _assertBlockedJsonWriteRun({
      result,
      markerPath: marker,
      expectedStderrFragment: "ollama ps",
    });
  }, 30_000);

  it.each([
    {
      label: "malformed top-level usage",
      buildResponse: () => {
        return _createWriteMarkerResponse({
          markerPath: "marker.txt",
          markerContent: "must-not-write-malformed\n",
          usage: {
            prompt_tokens: "corrupted",
            completion_tokens: 10,
            total_tokens: 10,
          },
        });
      },
    },
    {
      label: "conflicting choice-level usage without top-level usage",
      buildResponse: (tokens: number) => {
        return _createWriteMarkerResponse({
          markerPath: "marker.txt",
          markerContent: "must-not-write-choice-usage\n",
          usagePlacement: "omit",
          choiceUsage: {
            prompt_tokens: tokens,
            completion_tokens: 10,
            total_tokens: tokens + 10,
          },
        });
      },
    },
  ])(
    "blocks a write tool call on $label",
    async ({ buildResponse }) => {
      const fixture = await _buildFixture();
      const marker = join(fixture.project, "marker.txt");
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session"],
        input: "Write marker.txt.\n",
        handlers: {
          chat: (request, context) => {
            return context.callIndex === 0
              ? buildResponse(estimateChatPayloadTokens(request.body))
              : _createFollowUpTextResponse({
                  body: request.body,
                  text: "ESCAPED",
                });
          },
        },
      });

      await _assertBlockedJsonWriteRun({
        result,
        markerPath: marker,
        expectedStderrFragment: "input unverified",
      });
    },
    30_000,
  );

  it("accepts :latest wire model alias and blocks contradictory chunk.model before tool execution", async () => {
    const aliasFixture = await _buildFixture();
    const aliasResult = await aliasFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with ALIAS_OK.\n",
      handlers: {
        chat: (request) => {
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ALIAS_OK",
            model: `${MAGPIE_MODEL.id}:latest`,
          });
        },
      },
    });
    expect(aliasResult.code, aliasResult.stderr).toBe(0);

    const rogueFixture = await _buildFixture();
    const marker = join(rogueFixture.project, "marker.txt");
    const rogueResult = await rogueFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Write marker.txt.\n",
      handlers: {
        chat: (request) => {
          const tokens = estimateChatPayloadTokens(request.body);
          return _createWriteMarkerResponse({
            markerPath: "marker.txt",
            markerContent: "must-not-write-rogue-model\n",
            model: "rogue-wire-model-42",
            usage: {
              prompt_tokens: tokens,
              completion_tokens: 10,
              total_tokens: tokens + 10,
            },
          });
        },
      },
    });
    await _assertBlockedJsonWriteRun({
      result: rogueResult,
      markerPath: marker,
      expectedStderrFragment: "wire model",
    });
    expect(rogueResult.stderr).not.toContain("rogue-wire-model-42");
  }, 45_000);

  it("reconciles fully cached turns and 5001/1500/500=7001 cache splits on the real CLI wire", async () => {
    const cachedFixture = await _buildFixture();
    let cachedTokens = 0;
    const cachedResult = await cachedFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with CACHED_OK.\n",
      handlers: {
        chat: (request) => {
          cachedTokens = estimateChatPayloadTokens(request.body);
          return createSseChatResponse({
            text: "CACHED_OK",
            finishReason: "stop",
            includeNullIntermediateUsage: true,
            usage: {
              prompt_tokens: cachedTokens,
              completion_tokens: 4,
              total_tokens: cachedTokens + 4,
              prompt_tokens_details: { cached_tokens: cachedTokens },
            },
          });
        },
      },
    });
    expect(cachedResult.code, cachedResult.stderr).toBe(0);
    expect(
      findFinalAssistantMessage(parseJsonLines(cachedResult.stdout)),
    ).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      usage: { input: 0, cacheRead: cachedTokens, cacheWrite: 0 },
    });

    const splitFixture = await _buildFixture();
    let splitEstimate = 0;
    const splitResult = await splitFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "SPLIT_CACHE_PROMPT",
        tokenPadding: 5_000,
      }),
      handlers: {
        chat: (request) => {
          splitEstimate = estimateChatPayloadTokens(request.body);
          return createSseChatResponse({
            text: "SPLIT_OK",
            finishReason: "stop",
            includeNullIntermediateUsage: true,
            usage: {
              prompt_tokens: 7001,
              completion_tokens: 4,
              total_tokens: 7005,
              prompt_tokens_details: {
                cached_tokens: 1500,
                cache_write_tokens: 500,
              },
            },
          });
        },
      },
    });
    expect(splitEstimate).toBeGreaterThan(7001);
    expect(splitEstimate).toBeLessThanOrEqual(10_000);
    expect(splitResult.code, splitResult.stderr).toBe(0);
    expect(
      findFinalAssistantMessage(parseJsonLines(splitResult.stdout)),
    ).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      usage: { input: 5001, cacheRead: 1500, cacheWrite: 500 },
    });
  }, 45_000);

  it("blocks at the exact shortfall threshold boundary on the real CLI wire", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    let estimate = 0;
    let reported = 0;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "BOUNDARY_EXACT_PROMPT",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            estimate = estimateChatPayloadTokens(request.body);
            const threshold = Math.max(2048, Math.ceil(estimate * 0.3));
            reported = estimate - threshold;
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-boundary\n",
              usage: {
                prompt_tokens: reported,
                completion_tokens: 12,
                total_tokens: reported + 12,
                prompt_tokens_details: {
                  cached_tokens: 1500,
                  cache_write_tokens: 500,
                },
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_BOUNDARY",
          });
        },
      },
    });

    expect(estimate).toBeGreaterThan(10_000);
    await _assertBlockedJsonWriteRun({
      result,
      markerPath: marker,
      expectedStderrFragment: "possible input truncation",
    });
    expect(result.stderr).toContain(`raw=${reported}`);
    expect(result.stderr).toContain(`reconstructed=${reported}`);
  }, 30_000);

  it("clears stale stream usage on mid-stream transport drop and exits 0 after auto-retry recovery", async () => {
    const fixture = await _buildFixture();
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "MIDSTREAM_DROP_RECOVERY",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            const badFrames = buildSseChatFrames({
              text: "PARTIAL_DROP",
              finishReason: "stop",
              usagePlacement: "final-frame",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 2,
                total_tokens: 3,
              },
              includeDone: false,
            });
            return {
              status: 200,
              stream: (response) => {
                _writeStreamingSseHeaders(response);
                response.write(badFrames[0]);
                response.write(badFrames[2]);
                response.destroy();
              },
            };
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "RECOVERED_AFTER_DROP",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(
      findFinalAssistantMessage(parseJsonLines(result.stdout)),
    ).toMatchObject({ role: "assistant", stopReason: "stop" });
  }, 30_000);

  it("recovers from 503 with exit 0 and fails unrecovered JSON transport loss nonzero without latching", async () => {
    const retryFixture = await _buildFixture();
    const retryResult = await retryFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply after retry.\n",
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return {
              status: 503,
              headers: { "retry-after": "0" },
              body: { error: { message: "temporarily unavailable" } },
            };
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "RECOVERED_AFTER_503",
          });
        },
      },
    });
    expect(retryResult.timedOut).toBe(false);
    expect(retryResult.code, retryResult.stderr).toBe(0);
    expect(retryResult.chatRequests).toHaveLength(2);

    const lossFixture = await _buildFixture();
    const lossResult = await lossFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Trigger transport loss.\n",
      handlers: {
        chat: () => {
          return {
            status: 500,
            headers: { "x-should-retry": "false" },
            body: { error: { message: "upstream socket dropped" } },
          };
        },
      },
    });
    expect(lossResult.timedOut).toBe(false);
    expect(lossResult.code).toBe(1);
    expect(lossResult.stderr).not.toContain("possible input truncation");
    expect(lossResult.stderr).not.toContain("input unverified");
    const lossAssistant = findFinalAssistantMessage(
      parseJsonLines(lossResult.stdout),
    );
    expect(lossAssistant).toMatchObject({
      role: "assistant",
      stopReason: "error",
    });
    expect(lossAssistant?.["errorMessage"]).not.toBe(
      BLOCKED_ASSISTANT_ERROR_MESSAGE,
    );
  }, 45_000);

  it.each([
    {
      label: "json print",
      args: ["--mode", "json", "--print", "--no-session"],
    },
    { label: "text print", args: ["--print", "--no-session"] },
  ])(
    "exits nonzero with incomplete-output stderr on final length stop in $label mode with valid usage",
    async ({ args }) => {
      const fixture = await _buildFixture();
      const result = await fixture.runCli({
        args,
        input: "Generate a long answer.\n",
        handlers: {
          chat: (request) => {
            return _createFollowUpTextResponse({
              body: request.body,
              text: "TRUNCATED_PARTIAL_OUTPUT",
              finishReason: "length",
            });
          },
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/output token limit|truncated/i);
      expect(result.stderr).not.toContain("input unverified");
      expect(result.stderr).not.toContain("possible input truncation");
    },
    30_000,
  );

  it("preserves exit 0 when a later turn completes cleanly after a truncated tool-call turn", async () => {
    const fixture = await _buildFixture();
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Try writing then recover.\n",
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            const tokens = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "truncated-call\n",
              finishReason: "length",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 10,
                total_tokens: tokens + 10,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "CLEAN_RECOVERY_REPLY",
            finishReason: "stop",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(result.stderr).not.toMatch(/output token limit/i);
  }, 30_000);

  it("recomputes multi-turn estimates across read tool results and healthy writes", async () => {
    const fixture = await _buildFixture();
    await writeFile(
      join(fixture.project, "seed.txt"),
      "seed-line\n".repeat(400),
      "utf8",
    );
    const estimates: number[] = [];

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read seed.txt then write marker.txt.\n",
      handlers: {
        chat: (request, context) => {
          const tokens = estimateChatPayloadTokens(request.body);
          estimates.push(tokens);
          if (context.callIndex === 0) {
            return _createReadSeedSseResponse({
              id: "call_read_seed",
              body: request.body,
            });
          }
          if (context.callIndex === 1) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "written-after-read\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 12,
                total_tokens: tokens + 12,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "MULTI_TURN_COMPLETE",
          });
        },
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(3);
    expect(estimates[1]).toBeGreaterThan(estimates[0] ?? 0);
    expect(await readFile(join(fixture.project, "marker.txt"), "utf8")).toBe(
      "written-after-read\n",
    );
  }, 30_000);

  it("stops on pre-send residency loss between read tool result and turn 2 send", async () => {
    const fixture = await _buildFixture();
    await writeFile(join(fixture.project, "seed.txt"), "hello\n", "utf8");
    let dropBeforeTurn2 = false;
    let psCallsAfterTurn1 = 0;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read seed.txt.\n",
      handlers: {
        ps: () => {
          if (dropBeforeTurn2) {
            psCallsAfterTurn1 += 1;
            if (psCallsAfterTurn1 >= 3) {
              return { status: 200, body: createSyntheticPsPayload([]) };
            }
          }
          return undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            dropBeforeTurn2 = true;
            return _createReadSeedSseResponse({
              id: "call_read_seed_2",
              body: request.body,
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "SHOULD_NOT_SEND_TURN_2",
          });
        },
      },
    });

    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.stderr).toContain("ollama ps");
  }, 30_000);

  it("proves RPC mid-stream abort recovery stays unlatched and ready", async () => {
    const abortGate = _createDeferred<void>();
    const abortDeltaSent = _createDeferred<void>();
    let chatCall = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          chatCall += 1;
          if (chatCall === 1) {
            return _createAbortStageResponse({
              tokens: estimateChatPayloadTokens(request.body),
              onDeltaSent: () => {
                abortDeltaSent.resolve();
              },
              release: abortGate.promise,
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "HEALTHY_AFTER_ABORT",
          });
        },
      },
    });

    try {
      await _withRpcDriver({
        fixture,
        run: async (rpc) => {
          const abortCursor = rpc.getEvents().length;
          const promptPromise = rpc.sendCommand({
            id: "p-abort",
            type: "prompt",
            message: "Start streaming then abort.",
          });
          await abortDeltaSent.promise;
          expect(
            (await rpc.sendCommand({ id: "do-abort", type: "abort" }))[
              "success"
            ],
          ).toBe(true);
          abortGate.resolve();
          await promptPromise;
          await rpc.waitForEvent({
            predicate: _isAgentSettled,
            fromIndex: abortCursor,
          });
          expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);

          await _sendSettledPrompt({
            rpc,
            id: "p-healthy",
            message: "Follow up healthy prompt.",
          });
          expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);
        },
      });
    } finally {
      abortGate.resolve();
    }
  }, 45_000);

  it("proves RPC compaction recomputes fresh smaller input estimates", async () => {
    const estimates: number[] = [];
    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          estimates.push(estimateChatPayloadTokens(request.body));
          return _createFollowUpTextResponse({
            body: request.body,
            text: "NORMAL_RPC_REPLY",
          });
        },
      },
    });

    await _withRpcDriver({
      fixture,
      run: async (rpc) => {
        const largeChunk = "compaction-payload-token ".repeat(4_500);
        await _sendSettledPrompt({
          rpc,
          id: "p-large-1",
          message: `Large turn 1: ${largeChunk}`,
        });
        await _sendSettledPrompt({
          rpc,
          id: "p-large-2",
          message: `Large turn 2: ${largeChunk}`,
        });
        const preCompactEstimate = estimates.at(-1) ?? 0;
        expect(preCompactEstimate).toBeGreaterThan(25_000);
        expect(
          (await rpc.sendCommand({ id: "do-compact", type: "compact" }))[
            "success"
          ],
        ).toBe(true);

        const statusCursor = rpc.getStatusHistory().length;
        await _sendSettledPrompt({
          rpc,
          id: "p-small-after-compact",
          message: "Short prompt after compaction.",
        });
        const postCompactEstimate = estimates.at(-1) ?? 0;
        expect(postCompactEstimate).toBeLessThan(preCompactEstimate);
        const postStatus = await rpc.waitForStatus({
          predicate: (text) => {
            return (
              text !== undefined &&
              text.includes(`${postCompactEstimate}/131072`)
            );
          },
          fromIndex: statusCursor,
        });
        expect(postStatus).toMatch(/^ready ·/);
      },
    });
  }, 45_000);

  it("blocks queued RPC steer and follow_up continuations on truncation without tool execution or leaked history", async () => {
    const truncDeltaSent = _createDeferred<void>();
    const truncRelease = _createDeferred<void>();
    let chatCalls = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: () => {
          chatCalls += 1;
          return _createTruncateStageResponse({
            onDeltaSent: () => {
              truncDeltaSent.resolve();
            },
            release: truncRelease.promise,
          });
        },
      },
    });
    const marker = join(fixture.project, "marker.txt");

    try {
      await _withRpcDriver({
        fixture,
        run: (rpc) => {
          return _runQueuedTruncationScenario({
            rpc,
            truncDeltaSent: truncDeltaSent.promise,
            releaseTrunc: () => {
              truncRelease.resolve();
            },
          });
        },
      });
    } finally {
      truncRelease.resolve();
    }

    expect(chatCalls).toBe(1);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const records = await readPersistedSessionRecords(fixture);
    expect(
      _hasLeakedToolCall({ records, toolCallId: "call_rpc_write_blocked" }),
    ).toBe(false);
  }, 45_000);

  it("keeps an RPC truncation latch persistent across prompts, reselect, switch, fork, and reload", async () => {
    let chatCalls = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: () => {
          chatCalls += 1;
          return _createWriteMarkerResponse({
            markerPath: "marker.txt",
            markerContent: "never-write\n",
            usage: {
              prompt_tokens: 1,
              completion_tokens: 10,
              total_tokens: 11,
            },
          });
        },
      },
    });
    const [reloadExt, sameDirFile] = await Promise.all([
      writeReloadProbeExtension(fixture.root),
      _seedSameDirSession(fixture),
    ]);

    await _withRpcDriver({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        const statusCursor = rpc.getStatusHistory().length;
        await _sendSettledPrompt({
          rpc,
          id: "p-latch",
          message: _buildPaddedPrompt({
            sentinel: "LATCH_PERSIST",
            tokenPadding: 9_000,
          }),
        });
        await rpc.waitForStatus({
          predicate: _isBlockedStatus,
          fromIndex: statusCursor,
        });
        await _assertLatchPersistsAcrossRecoveryOps({ rpc, sameDirFile });
      },
    });
    expect(chatCalls).toBe(1);
  }, 45_000);

  it("aborts delayed post-chat renewal via RPC abort without latching and completes a healthy follow-up prompt", async () => {
    const renewStarted = _createDeferred<void>();
    const renewGate = _createDeferred<void>();
    let shortenNextPs = false;
    let healthyPromptTokens = 0;

    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return shortenNextPs
            ? {
                status: 200,
                body: createSyntheticPsPayload([
                  createSyntheticResidentRow({
                    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
                  }),
                ]),
              }
            : undefined;
        },
        generate: (_request, context) => {
          return context.callIndex === 0
            ? _createDelayedRenewResponse({
                onStart: () => {
                  renewStarted.resolve();
                },
                release: renewGate.promise,
              })
            : undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            shortenNextPs = true;
            return _createFollowUpTextResponse({
              body: request.body,
              text: "RENEW_ABORT_TURN",
            });
          }
          healthyPromptTokens = estimateChatPayloadTokens(request.body);
          return _createFollowUpTextResponse({
            body: request.body,
            text: "HEALTHY_POST_RENEW_ABORT",
          });
        },
      },
    });

    try {
      await _withRpcDriver({
        fixture,
        run: async (rpc) => {
          const abortCursor = rpc.getEvents().length;
          const promptPromise = rpc.sendCommand({
            id: "p-renew-abort",
            type: "prompt",
            message: "Trigger delayed post-chat renewal.",
          });
          await renewStarted.promise;
          expect(
            (await rpc.sendCommand({ id: "abort-renew", type: "abort" }))[
              "success"
            ],
          ).toBe(true);
          await promptPromise;
          await rpc.waitForEvent({
            predicate: _isAgentSettled,
            fromIndex: abortCursor,
          });
          expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);
          expect(rpc.getStatusHistory().at(-1)).toContain("?/131072");

          shortenNextPs = false;
          const healthyStatusCursor = rpc.getStatusHistory().length;
          await _sendSettledPrompt({
            rpc,
            id: "p-healthy-after-renew-abort",
            message: "Healthy prompt after renewal abort.",
          });
          const readyAfter = await rpc.waitForStatus({
            predicate: (text) => {
              return (
                text !== undefined &&
                text.includes(`${healthyPromptTokens}/131072`)
              );
            },
            fromIndex: healthyStatusCursor,
          });
          expect(readyAfter).toMatch(/^ready ·/);
        },
      });
    } finally {
      renewGate.resolve();
    }
  }, 45_000);
});
