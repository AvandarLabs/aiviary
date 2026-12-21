import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "./cliFixture/cliFixtureSseHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import {
  createFollowUpTextResponse,
  createReadSeedSseResponse,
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

describe("Magpie real-CLI output-limit handling and multi-turn accounting", () => {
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
            return createFollowUpTextResponse({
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
            return createWriteMarkerResponse({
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
          return createFollowUpTextResponse({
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
            return createReadSeedSseResponse({
              id: "call_read_seed",
              body: request.body,
            });
          }
          if (context.callIndex === 1) {
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "written-after-read\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 12,
                total_tokens: tokens + 12,
              },
            });
          }
          return createFollowUpTextResponse({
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
            return createReadSeedSseResponse({
              id: "call_read_seed_2",
              body: request.body,
            });
          }
          return createFollowUpTextResponse({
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
});
