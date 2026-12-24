import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliEndpointResponse,
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  buildSseChatFrames,
  estimateChatPayloadTokens,
} from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import {
  isAgentSettled,
  sendSettledPrompt,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  buildPaddedPrompt,
  createAbortStageResponse,
  createDeferred,
  createFollowUpTextResponse,
  createWriteMarkerResponse,
  waitUntilCloseOrRelease,
  writeStreamingSseHeaders,
} from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  closeTrackedFixtures,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTrackedFixture,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

const _REPEAT_PASSAGE_UNIT =
  "RUNTIME_PRECEDENCE_REPEAT_PASSAGE_0123456789_ABCDEFGHIJKLMNOPQRS";

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Counts non-overlapping occurrences of `needle` inside `haystack`. */
function _countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Creates a paused SSE batch triggering a repetition stop after release. */
function _createPausedRepetitionBatchResponse(
  options: Readonly<{
    body: unknown;
    onStarted: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  const frames = buildSseChatFrames({
    toolCalls: [
      makeReadToolCallFromOptions({ id: "call_rpc_rep_3", path: "seed.txt" }),
      makeReadToolCallFromOptions({ id: "call_rpc_rep_4", path: "seed.txt" }),
      makeReadToolCallFromOptions({ id: "call_rpc_rep_5", path: "seed.txt" }),
      makeWriteToolCallFromOptions({
        id: "call_rpc_rep_marker",
        path: "marker.txt",
        content: "must-not-write\n",
      }),
    ],
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usagePlacement: "final-frame",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 16,
      total_tokens: tokens + 16,
    },
  });
  return {
    status: 200,
    stream: async (response) => {
      writeStreamingSseHeaders(response);
      response.write(frames[0]);
      options.onStarted();
      await waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        frames.slice(1).forEach((frame) => {
          response.write(frame);
        });
        response.end();
      }
    },
  };
}

/** Queues steer and follow_up on RPC and releases the paused batch. */
async function _queueMessagesDuringBatch(
  options: Readonly<{
    rpc: RpcSessionDriver;
    batchStarted: Promise<void>;
    releaseBatch: () => void;
  }>,
): Promise<void> {
  await options.batchStarted;
  const steer = await options.rpc.sendCommand({
    id: "steer-q",
    type: "steer",
    message: "Queued steer during guard stop",
  });
  const follow = await options.rpc.sendCommand({
    id: "follow-q",
    type: "follow_up",
    message: "Queued follow_up during guard stop",
  });
  expect(steer["success"]).toBe(true);
  expect(follow["success"]).toBe(true);
  options.releaseBatch();
}

type QueuedGuardStopOptions = {
  rpc: RpcSessionDriver;
  batchStarted: Promise<void>;
  releaseBatch: () => void;
  getChatTurn: () => number;
  marker: string;
};

/** Drives queued steer/follow_up during a guard stop and verifies hand-back. */
async function _runQueuedGuardStopAndFreshPrompt(
  options: Readonly<QueuedGuardStopOptions>,
): Promise<void> {
  const { rpc } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-guard-stop",
    type: "prompt",
    message: "Trigger loop stop with queued messages.",
  });
  await _queueMessagesDuringBatch({
    rpc,
    batchStarted: options.batchStarted,
    releaseBatch: options.releaseBatch,
  });
  await promptPromise;
  await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex: cursor });

  expect(options.getChatTurn()).toBe(3);
  await expect(stat(options.marker)).rejects.toMatchObject({ code: "ENOENT" });
  await rpc.waitForStderr({ text: "Magpie stopped the run:" });
  expect(_countOccurrences(rpc.getStderr(), "Magpie stopped the run:")).toBe(1);
  expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);
  expect(rpc.isAlive()).toBe(true);
  expect(
    rpc
      .getEvents()
      .slice(cursor)
      .some((event) => {
        return (
          event["type"] === "extension_ui_request" &&
          event["method"] === "notify" &&
          typeof event["message"] === "string" &&
          event["message"].includes("Magpie stopped the run:")
        );
      }),
  ).toBe(true);
}

/** Aborts a paused RPC stream and verifies no guard stop and clean recovery. */
async function _runStalledStreamAbortAndRecover(
  options: Readonly<{
    rpc: RpcSessionDriver;
    streamStarted: Promise<void>;
    releaseStream: () => void;
  }>,
): Promise<void> {
  const { rpc } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-stalled",
    type: "prompt",
    message: "Stream then cancel.",
  });
  await options.streamStarted;
  expect(
    (await rpc.sendCommand({ id: "do-abort", type: "abort" }))["success"],
  ).toBe(true);
  options.releaseStream();
  await promptPromise;
  await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex: cursor });
  await rpc.waitForStderr({
    text: "Checks unverified: no checks were declared with --magpie-checks.",
    count: 1,
  });
  expect(rpc.getStderr()).not.toContain("Magpie stopped the run:");
  expect(
    _countOccurrences(
      rpc.getStderr(),
      "Checks unverified: no checks were declared with --magpie-checks.",
    ),
  ).toBe(1);
  await sendSettledPrompt({
    rpc,
    id: "p-after-cancel",
    message: "Fresh prompt after cancellation.",
  });
  await rpc.waitForStderr({
    text: "Checks unverified: no checks were declared with --magpie-checks.",
    count: 2,
  });
  expect(rpc.getStderr()).not.toContain("Magpie stopped the run:");
  expect(
    _countOccurrences(
      rpc.getStderr(),
      "Checks unverified: no checks were declared with --magpie-checks.",
    ),
  ).toBe(2);
  expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);
  expect(rpc.isAlive()).toBe(true);
}

/** Builds the 5-turn RPC script for paused guard stop + fresh recovery turn. */
function _buildRpcQueuedStopSteps(
  options: Readonly<{
    onTurn: () => void;
    onBatchStarted: () => void;
    releaseBatch: Promise<void>;
  }>,
): ScriptedChatStep[] {
  const readSeed = (id: string): ScriptedChatStep => {
    return (req) => {
      options.onTurn();
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({ id, path: "seed.txt" }),
      });
    };
  };
  return [
    readSeed("call_rpc_r1"),
    readSeed("call_rpc_r2"),
    (req) => {
      options.onTurn();
      return _createPausedRepetitionBatchResponse({
        body: req.body,
        onStarted: options.onBatchStarted,
        release: options.releaseBatch,
      });
    },
    readSeed("call_fresh_r1"),
    (req) => {
      options.onTurn();
      return createFollowUpTextResponse({
        body: req.body,
        text: "FRESH_RPC_PROMPT_OK",
      });
    },
  ];
}

describe("Magpie real-CLI RPC recovery, cancellation, and runtime precedence", () => {
  it("stops RPC queued steer/follow_up continuations on a guard stop and accepts a fresh prompt", async () => {
    const batchStarted = createDeferred<void>();
    const batchRelease = createDeferred<void>();
    let chatTurn = 0;
    const steps = _buildRpcQueuedStopSteps({
      onTurn: () => {
        chatTurn += 1;
      },
      onBatchStarted: () => {
        batchStarted.resolve();
      },
      releaseBatch: batchRelease.promise,
    });
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: { chat: createScriptedChatHandler(steps) },
    });
    await writeFile(join(fixture.project, "seed.txt"), "rpc-seed\n", "utf8");

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        try {
          await _runQueuedGuardStopAndFreshPrompt({
            rpc,
            batchStarted: batchStarted.promise,
            releaseBatch: () => {
              batchRelease.resolve();
            },
            getChatTurn: () => {
              return chatTurn;
            },
            marker: join(fixture.project, "marker.txt"),
          });
          await sendSettledPrompt({
            rpc,
            id: "p-fresh-after-stop",
            message: "Start fresh prompt after guard stop.",
          });
          expect(chatTurn).toBe(5);
        } finally {
          batchRelease.resolve();
        }
      },
    });
  }, 45_000);

  it("aborts a stalled SSE stream via RPC abort with zero guard diagnosis and recovers cleanly", async () => {
    const streamStarted = createDeferred<void>();
    const streamRelease = createDeferred<void>();
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (req) => {
            return createAbortStageResponse({
              tokens: estimateChatPayloadTokens(req.body),
              onDeltaSent: () => {
                streamStarted.resolve();
              },
              release: streamRelease.promise,
            });
          },
          (req) => {
            return createFollowUpTextResponse({
              body: req.body,
              text: "POST_CANCEL_RECOVERY_OK",
            });
          },
        ]),
      },
    });

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        try {
          await _runStalledStreamAbortAndRecover({
            rpc,
            streamStarted: streamStarted.promise,
            releaseStream: () => {
              streamRelease.resolve();
            },
          });
        } finally {
          streamRelease.resolve();
        }
      },
    });
  }, 45_000);

  it("preserves runtime refusal precedence with a single diagnostic and no guard double report", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: buildPaddedPrompt({
        sentinel: "RUNTIME_PREC_SECRET_SENTINEL",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: createScriptedChatHandler([
          () => {
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write\n",
              text: _REPEAT_PASSAGE_UNIT.repeat(3),
              usage: {
                prompt_tokens: 1,
                completion_tokens: 12,
                total_tokens: 13,
              },
            });
          },
        ]),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.stderr).toContain("possible input truncation");
    expect(result.stderr).not.toContain("Magpie stopped the run:");
    expect(result.stderr).not.toContain("RUNTIME_PREC_SECRET_SENTINEL");
  }, 30_000);
});
