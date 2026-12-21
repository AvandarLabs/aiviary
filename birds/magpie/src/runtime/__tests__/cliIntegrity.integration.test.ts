import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession/bindSession.ts";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import {
  findFinalAssistantMessage,
  parseJsonLines,
  readPersistedSessionRecords,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import { estimateChatPayloadTokens } from "./cliFixture/cliFixtureSseHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import { assertBlockedJsonWriteRun } from "./cliIntegrityRpcHelpers.ts";
import {
  buildPaddedPrompt,
  createFollowUpTextResponse,
  createWriteMarkerResponse,
} from "./cliIntegritySseHelpers.ts";
import { createSyntheticPsPayload } from "./observations.ts";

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
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "verified-write-ok\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return createFollowUpTextResponse({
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
      input: buildPaddedPrompt({ sentinel, tokenPadding: 9_000 }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            observedEstimate = estimateChatPayloadTokens(request.body);
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-be-written\n",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 14,
                total_tokens: 15,
              },
            });
          }
          return createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_FOLLOW_UP",
          });
        },
      },
    });

    expect(observedEstimate).toBeGreaterThan(10_000);
    await assertBlockedJsonWriteRun({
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
      input: buildPaddedPrompt({ sentinel, tokenPadding: 9_000 }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return createWriteMarkerResponse({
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
          return createFollowUpTextResponse({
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
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-missing-usage\n",
              includeNullIntermediateUsage: true,
              usagePlacement: "omit",
            });
          }
          return createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_MISSING_USAGE",
          });
        },
      },
    });

    await assertBlockedJsonWriteRun({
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
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-post-ps-fail\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_POST_PS_FAIL",
          });
        },
      },
    });

    await assertBlockedJsonWriteRun({
      result,
      markerPath: marker,
      expectedStderrFragment: "ollama ps",
    });
  }, 30_000);

  it.each([
    {
      label: "malformed top-level usage",
      buildResponse: () => {
        return createWriteMarkerResponse({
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
        return createWriteMarkerResponse({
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
              : createFollowUpTextResponse({
                  body: request.body,
                  text: "ESCAPED",
                });
          },
        },
      });

      await assertBlockedJsonWriteRun({
        result,
        markerPath: marker,
        expectedStderrFragment: "input unverified",
      });
    },
    30_000,
  );
});
