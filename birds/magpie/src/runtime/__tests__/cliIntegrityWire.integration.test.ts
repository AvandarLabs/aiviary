import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession/bindSession.ts";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import {
  findFinalAssistantMessage,
  parseJsonLines,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import {
  buildSseChatFrames,
  createSseChatResponse,
  estimateChatPayloadTokens,
} from "./cliFixture/cliFixtureSseHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import { assertBlockedJsonWriteRun } from "./cliIntegrityRpcHelpers.ts";
import {
  buildPaddedPrompt,
  createFollowUpTextResponse,
  createWriteMarkerResponse,
  writeStreamingSseHeaders,
} from "./cliIntegritySseHelpers.ts";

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

describe("Magpie real-CLI wire model, cache reconciliation, and retry recovery", () => {
  it("accepts :latest wire model alias and blocks contradictory chunk.model before tool execution", async () => {
    const aliasFixture = await _buildFixture();
    const aliasResult = await aliasFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with ALIAS_OK.\n",
      handlers: {
        chat: (request) => {
          return createFollowUpTextResponse({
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
          return createWriteMarkerResponse({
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
    await assertBlockedJsonWriteRun({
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
      input: buildPaddedPrompt({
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
      input: buildPaddedPrompt({
        sentinel: "BOUNDARY_EXACT_PROMPT",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            estimate = estimateChatPayloadTokens(request.body);
            const threshold = Math.max(2048, Math.ceil(estimate * 0.3));
            reported = estimate - threshold;
            return createWriteMarkerResponse({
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
          return createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_BOUNDARY",
          });
        },
      },
    });

    expect(estimate).toBeGreaterThan(10_000);
    await assertBlockedJsonWriteRun({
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
      input: buildPaddedPrompt({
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
                writeStreamingSseHeaders(response);
                response.write(badFrames[0]);
                response.write(badFrames[2]);
                response.destroy();
              },
            };
          }
          return createFollowUpTextResponse({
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
          return createFollowUpTextResponse({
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
});
