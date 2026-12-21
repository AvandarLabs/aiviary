import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliEndpointResponse,
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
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
  buildReadToolCall,
  buildWriteToolCall,
  closeTrackedFixtures,
  createCappedChatHandler,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTrackedFixture,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

const _REPEAT_PASSAGE_UNIT =
  "M3_PRECEDENCE_REPEAT_PASSAGE_0123456789_ABCDEFGHIJKLMNOPQRSTUVWX";

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Seeds `count` distinct readable files (`u00.txt`...) and `progress.txt`. */
async function _seedUniqueReadFiles(
  projectDir: string,
  count: number,
): Promise<void> {
  await Promise.all([
    writeFile(join(projectDir, "progress.txt"), "v0\n", "utf8"),
    ...Array.from({ length: count }, (_unused, index) => {
      const name = `u${String(index).padStart(2, "0")}.txt`;
      return writeFile(join(projectDir, name), `file-${index}\n`, "utf8");
    }),
  ]);
}

/** Counts non-overlapping occurrences of `needle` inside `haystack`. */
function _countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Builds turn `0..98` tool calls with verified edits every 15 turns. */
function _buildHundredTurnStep(
  options: Readonly<{ body: unknown; callIndex: number }>,
): CliEndpointResponse {
  const { body, callIndex } = options;
  if (callIndex === 14) {
    return createGuardSseTurn({
      body,
      toolCall: buildWriteToolCall({
        id: "call_add_15",
        path: "added.txt",
        content: "added-on-turn-15\n",
      }),
    });
  }
  if ((callIndex + 1) % 15 === 0) {
    return createGuardSseTurn({
      body,
      toolCall: buildWriteToolCall({
        id: `call_progress_${callIndex + 1}`,
        path: "progress.txt",
        content: `v${callIndex + 1}\n`,
      }),
    });
  }
  return createGuardSseTurn({
    body,
    toolCall: buildReadToolCall({
      id: `call_u_${callIndex}`,
      path: `u${String(callIndex).padStart(2, "0")}.txt`,
    }),
  });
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
      buildReadToolCall({ id: "call_rpc_rep_3", path: "seed.txt" }),
      buildReadToolCall({ id: "call_rpc_rep_4", path: "seed.txt" }),
      buildReadToolCall({ id: "call_rpc_rep_5", path: "seed.txt" }),
      buildWriteToolCall({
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

/** Builds the 4-turn script that corrupts `.git` after capture then loops. */
function _buildUnknownDeltaSteps(projectDir: string): ScriptedChatStep[] {
  return [
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildWriteToolCall({
          id: "call_capture_ok",
          path: "note.txt",
          content: "v1\n",
        }),
      });
    },
    async (req) => {
      await writeFile(
        join(projectDir, ".git"),
        "gitdir: ./missing-admin\n",
        "utf8",
      );
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildReadToolCall({ id: "call_unk_r1", path: "note.txt" }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: buildReadToolCall({ id: "call_unk_r2", path: "note.txt" }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCalls: [
          buildReadToolCall({ id: "call_unk_r3", path: "note.txt" }),
          buildReadToolCall({ id: "call_unk_r4", path: "note.txt" }),
          buildReadToolCall({ id: "call_unk_r5", path: "note.txt" }),
        ],
      });
    },
  ];
}

/** Queues steer and follow_up on RPC and releases the paused batch. */
async function _queueMessagesDuringBatch(
  rpc: Readonly<RpcSessionDriver>,
  batchStarted: Promise<void>,
  releaseBatch: () => void,
): Promise<void> {
  await batchStarted;
  const steer = await rpc.sendCommand({
    id: "steer-q",
    type: "steer",
    message: "Queued steer during guard stop",
  });
  const follow = await rpc.sendCommand({
    id: "follow-q",
    type: "follow_up",
    message: "Queued follow_up during guard stop",
  });
  expect(steer["success"]).toBe(true);
  expect(follow["success"]).toBe(true);
  releaseBatch();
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
  await _queueMessagesDuringBatch(
    rpc,
    options.batchStarted,
    options.releaseBatch,
  );
  await promptPromise;
  await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex: cursor });

  expect(options.getChatTurn()).toBe(3);
  await expect(stat(options.marker)).rejects.toMatchObject({ code: "ENOENT" });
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

/** Aborts a paused RPC stream and verifies zero guard stderr and recovery. */
async function _runStalledStreamAbortAndRecover(
  options: Readonly<{
    rpc: RpcSessionDriver;
    streamStarted: Promise<void>;
    releaseStream: () => void;
  }>,
): Promise<void> {
  const { rpc } = options;
  const stderrBefore = rpc.getStderr();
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
  expect(rpc.getStderr()).toBe(stderrBefore);
  await sendSettledPrompt({
    rpc,
    id: "p-after-cancel",
    message: "Fresh prompt after cancellation.",
  });
  expect(rpc.getStderr()).toBe(stderrBefore);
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
        toolCall: buildReadToolCall({ id, path: "seed.txt" }),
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

describe("Magpie real-CLI budgets, hand-back, RPC recovery, and M3 precedence", () => {
  it.each([
    {
      label: "json print",
      args: ["--mode", "json", "--print", "--no-session"],
      isJson: true,
    },
    {
      label: "text print",
      args: ["--print", "--no-session"],
      isJson: false,
    },
  ])(
    "stops after 20 unchanged tool turns with single sanitized stderr and exit 1 in $label mode",
    async ({ args, isJson }) => {
      const fixture = await createTrackedFixture(fixtures);
      await _seedUniqueReadFiles(fixture.project, 21);

      const result = await fixture.runCli({
        args,
        input: "Read 20 unique files without modifying anything.\n",
        timeoutMs: 30_000,
        handlers: {
          chat: createCappedChatHandler({
            maxCalls: 20,
            handle: (request, context) => {
              return createGuardSseTurn({
                body: request.body,
                toolCall: buildReadToolCall({
                  id: `call_unchanged_${context.callIndex}`,
                  path: `u${String(context.callIndex).padStart(2, "0")}.txt`,
                }),
              });
            },
          }),
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.chatRequests).toHaveLength(20);
      expect(_countOccurrences(result.stderr, "Magpie stopped the run:")).toBe(
        1,
      );
      expect(result.stderr).toContain(
        "unchanged tool-turn budget exhausted (20 unchanged turns)",
      );
      expect(result.stderr).toContain("turns=20/100");
      expect(result.stderr).toContain("unchanged=20/20");
      expect(result.stderr).toContain("checkpoint=absent, baseline=absent");
      expect(result.stderr).toContain("checks unverified");
      if (isJson) {
        expect(() => {
          return parseJsonLines(result.stdout);
        }).not.toThrow();
      }
    },
    45_000,
  );

  it("allows a clean final answer on turn 100 after periodic verified changes", async () => {
    const fixture = await createTrackedFixture(fixtures);
    await _seedUniqueReadFiles(fixture.project, 100);

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input:
        "Run 99 tool turns with periodic progress then answer on turn 100.\n",
      timeoutMs: 60_000,
      handlers: {
        chat: createCappedChatHandler({
          maxCalls: 100,
          handle: (request, context) => {
            return context.callIndex < 99
              ? _buildHundredTurnStep({
                  body: request.body,
                  callIndex: context.callIndex,
                })
              : createFollowUpTextResponse({
                  body: request.body,
                  text: "TURN_100_CLEAN_ANSWER",
                });
          },
        }),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(100);
    expect(result.stderr).not.toContain("turn budget exhausted");
    expect(() => {
      return parseJsonLines(result.stdout);
    }).not.toThrow();
  }, 90_000);

  it("blocks continuation past turn 100 with accurate baseline delta and single sanitized stderr", async () => {
    const fixture = await createTrackedFixture(fixtures);
    await _seedUniqueReadFiles(fixture.project, 100);

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Keep calling tools through turn 100.\n",
      timeoutMs: 60_000,
      handlers: {
        chat: createCappedChatHandler({
          maxCalls: 100,
          handle: (request, context) => {
            return context.callIndex < 99
              ? _buildHundredTurnStep({
                  body: request.body,
                  callIndex: context.callIndex,
                })
              : createGuardSseTurn({
                  body: request.body,
                  toolCall: buildReadToolCall({
                    id: "call_turn_100_tool",
                    path: "u99.txt",
                  }),
                });
          },
        }),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(100);
    expect(_countOccurrences(result.stderr, "Magpie stopped the run:")).toBe(1);
    expect(result.stderr).toContain("turn budget exhausted (100-turn limit)");
    expect(result.stderr).toContain("turns=100/100");
    expect(result.stderr).toContain(
      "baseline delta: added=1, changed=1, deleted=0",
    );
    expect(result.stderr).toContain("checks unverified");
  }, 90_000);

  it("reports sanitized unknown baseline delta when post-capture workspace rescan fails", async () => {
    const fixture = await createTrackedFixture(fixtures);
    await writeFile(join(fixture.project, "note.txt"), "v0\n", "utf8");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Edit note then trigger a stop after workspace corruption.\n",
      handlers: {
        chat: createScriptedChatHandler(
          _buildUnknownDeltaSteps(fixture.project),
        ),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("baseline delta=unknown");
    expect(result.stderr).toContain("checks unverified");
    expect(result.stderr).not.toContain("missing-admin");
  }, 30_000);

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
    const fixture = await createTrackedFixture(fixtures, {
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
    const fixture = await createTrackedFixture(fixtures, {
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

  it("preserves M3 precedence with a single M3 diagnostic and no M4 double report", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: buildPaddedPrompt({
        sentinel: "M3_PREC_SECRET_SENTINEL",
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
    expect(result.stderr).not.toContain("M3_PREC_SECRET_SENTINEL");
  }, 30_000);
});
