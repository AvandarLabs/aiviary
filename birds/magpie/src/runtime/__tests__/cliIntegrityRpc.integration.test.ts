import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import {
  readPersistedSessionRecords,
  writeReloadProbeExtension,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import { estimateChatPayloadTokens } from "./cliFixture/cliFixtureSseHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import {
  assertLatchPersistsAcrossRecoveryOps,
  hasLeakedToolCall,
  isAgentSettled,
  isBlockedStatus,
  runQueuedTruncationScenario,
  seedSameDirSession,
  sendSettledPrompt,
  withRpcDriver,
} from "./cliIntegrityRpcHelpers.ts";
import {
  buildPaddedPrompt,
  createAbortStageResponse,
  createDeferred,
  createDelayedRenewResponse,
  createFollowUpTextResponse,
  createTruncateStageResponse,
  createWriteMarkerResponse,
} from "./cliIntegritySseHelpers.ts";
import {
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "./observations.ts";

const fixtures: CliFixture[] = [];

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

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI RPC integrity, abort, compaction, and renewal", () => {
  it("proves RPC mid-stream abort recovery stays unlatched and ready", async () => {
    const abortGate = createDeferred<void>();
    const abortDeltaSent = createDeferred<void>();
    let chatCall = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          chatCall += 1;
          if (chatCall === 1) {
            return createAbortStageResponse({
              tokens: estimateChatPayloadTokens(request.body),
              onDeltaSent: () => {
                abortDeltaSent.resolve();
              },
              release: abortGate.promise,
            });
          }
          return createFollowUpTextResponse({
            body: request.body,
            text: "HEALTHY_AFTER_ABORT",
          });
        },
      },
    });

    try {
      await withRpcDriver({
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
            predicate: isAgentSettled,
            fromIndex: abortCursor,
          });
          expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);

          await sendSettledPrompt({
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
          return createFollowUpTextResponse({
            body: request.body,
            text: "NORMAL_RPC_REPLY",
          });
        },
      },
    });

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        const largeChunk = "compaction-payload-token ".repeat(4_500);
        await sendSettledPrompt({
          rpc,
          id: "p-large-1",
          message: `Large turn 1: ${largeChunk}`,
        });
        await sendSettledPrompt({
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
        await sendSettledPrompt({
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
    const truncDeltaSent = createDeferred<void>();
    const truncRelease = createDeferred<void>();
    let chatCalls = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: () => {
          chatCalls += 1;
          return createTruncateStageResponse({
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
      await withRpcDriver({
        fixture,
        run: (rpc) => {
          return runQueuedTruncationScenario({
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
      hasLeakedToolCall({ records, toolCallId: "call_rpc_write_blocked" }),
    ).toBe(false);
  }, 45_000);

  it("keeps an RPC truncation latch persistent across prompts, reselect, switch, fork, and reload", async () => {
    let chatCalls = 0;
    const fixture = await _buildFixture({
      handlers: {
        chat: () => {
          chatCalls += 1;
          return createWriteMarkerResponse({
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
      seedSameDirSession(fixture),
    ]);

    await withRpcDriver({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        const statusCursor = rpc.getStatusHistory().length;
        await sendSettledPrompt({
          rpc,
          id: "p-latch",
          message: buildPaddedPrompt({
            sentinel: "LATCH_PERSIST",
            tokenPadding: 9_000,
          }),
        });
        await rpc.waitForStatus({
          predicate: isBlockedStatus,
          fromIndex: statusCursor,
        });
        await assertLatchPersistsAcrossRecoveryOps({ rpc, sameDirFile });
      },
    });
    expect(chatCalls).toBe(1);
  }, 45_000);

  it("aborts delayed post-chat renewal via RPC abort without latching and completes a healthy follow-up prompt", async () => {
    const renewStarted = createDeferred<void>();
    const renewGate = createDeferred<void>();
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
            ? createDelayedRenewResponse({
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
            return createFollowUpTextResponse({
              body: request.body,
              text: "RENEW_ABORT_TURN",
            });
          }
          healthyPromptTokens = estimateChatPayloadTokens(request.body);
          return createFollowUpTextResponse({
            body: request.body,
            text: "HEALTHY_POST_RENEW_ABORT",
          });
        },
      },
    });

    try {
      await withRpcDriver({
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
            predicate: isAgentSettled,
            fromIndex: abortCursor,
          });
          expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);
          expect(rpc.getStatusHistory().at(-1)).toContain("?/131072");

          shortenNextPs = false;
          const healthyStatusCursor = rpc.getStatusHistory().length;
          await sendSettledPrompt({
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
