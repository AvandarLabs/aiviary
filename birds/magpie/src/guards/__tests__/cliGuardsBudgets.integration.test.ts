import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliEndpointResponse,
  CliFixture,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { createFollowUpTextResponse } from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  closeTrackedFixtures,
  createCappedChatHandler,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTrackedFixture,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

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
      toolCall: makeWriteToolCallFromOptions({
        id: "call_add_15",
        path: "added.txt",
        content: "added-on-turn-15\n",
      }),
    });
  }
  if ((callIndex + 1) % 15 === 0) {
    return createGuardSseTurn({
      body,
      toolCall: makeWriteToolCallFromOptions({
        id: `call_progress_${callIndex + 1}`,
        path: "progress.txt",
        content: `v${callIndex + 1}\n`,
      }),
    });
  }
  return createGuardSseTurn({
    body,
    toolCall: makeReadToolCallFromOptions({
      id: `call_u_${callIndex}`,
      path: `u${String(callIndex).padStart(2, "0")}.txt`,
    }),
  });
}

/** Builds the 4-turn script that corrupts `.git` after capture then loops. */
function _buildUnknownDeltaSteps(projectDir: string): ScriptedChatStep[] {
  return [
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeWriteToolCallFromOptions({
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
        toolCall: makeReadToolCallFromOptions({
          id: "call_unk_r1",
          path: "note.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_unk_r2",
          path: "note.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCalls: [
          makeReadToolCallFromOptions({ id: "call_unk_r3", path: "note.txt" }),
          makeReadToolCallFromOptions({ id: "call_unk_r4", path: "note.txt" }),
          makeReadToolCallFromOptions({ id: "call_unk_r5", path: "note.txt" }),
        ],
      });
    },
  ];
}

describe("Magpie real-CLI turn and unchanged-turn budget guards", () => {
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
      const fixture = await createTrackedFixture({ tracked: fixtures });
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
                toolCall: makeReadToolCallFromOptions({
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
    const fixture = await createTrackedFixture({ tracked: fixtures });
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
    const fixture = await createTrackedFixture({ tracked: fixtures });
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
                  toolCall: makeReadToolCallFromOptions({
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
    const fixture = await createTrackedFixture({ tracked: fixtures });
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
});
