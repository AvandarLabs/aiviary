import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  findFinalAssistantMessage,
  parseJsonLines,
  readPersistedSessionRecords,
} from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { hasLeakedToolCall } from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import { createFollowUpTextResponse } from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  closeTrackedFixtures,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isRecord,
  makeEditToolCallFromOptions,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

const _THINKING_LOOP_UNIT =
  "SECRET_THINKING_LOOP_UNIT_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_";

const _FINAL_ONLY_REPEAT_UNIT =
  "FINAL_ONLY_REPEAT_PASSAGE_ALPHA_BETA_GAMMA_DELTA_EPSILON_ZETA_01";

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Builds the 3-turn mixed-batch loop script ending with a marker write. */
function _buildMixedBatchSteps(): ScriptedChatStep[] {
  return [
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_r1",
          path: "seed.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCall: makeReadToolCallFromOptions({
          id: "call_r2",
          path: "seed.txt",
        }),
      });
    },
    (req) => {
      return createGuardSseTurn({
        body: req.body,
        toolCalls: [
          makeReadToolCallFromOptions({ id: "call_other", path: "other.txt" }),
          makeReadToolCallFromOptions({ id: "call_r3", path: "seed.txt" }),
          makeReadToolCallFromOptions({ id: "call_r4", path: "seed.txt" }),
          makeReadToolCallFromOptions({ id: "call_r5", path: "seed.txt" }),
          makeWriteToolCallFromOptions({
            id: "call_marker_blocked",
            path: "marker.txt",
            content: "must-not-write\n",
          }),
        ],
      });
    },
  ];
}

/** Builds a failing-edit and identical-rewrite script without loop reset. */
function _buildUnchangedEditSteps(): ScriptedChatStep[] {
  const failingEdit = (id: string) => {
    return makeEditToolCallFromOptions({
      id,
      path: "target.txt",
      oldText: "MISSING_TEXT",
      newText: "BETA",
    });
  };
  return [
    createToolCallStep(failingEdit("call_fail_1")),
    createToolCallStep(failingEdit("call_fail_2")),
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_identical_write",
        path: "target.txt",
        content: "ALPHA\n",
      }),
    ),
    createToolBatchStep([
      failingEdit("call_fail_3"),
      failingEdit("call_fail_4"),
      failingEdit("call_fail_5"),
      makeWriteToolCallFromOptions({
        id: "call_after_unchanged_stop",
        path: "marker.txt",
        content: "must-not-write\n",
      }),
    ]),
  ];
}

/** Builds a 9-turn script proving a verified edit resets repetition state. */
function _buildProgressResetSteps(): ScriptedChatStep[] {
  const readTargetCall = (id: string) => {
    return makeReadToolCallFromOptions({ id, path: "target.txt" });
  };
  return [
    createToolCallStep(readTargetCall("call_pre_0")),
    createToolCallStep(readTargetCall("call_pre_1")),
    createToolBatchStep([
      readTargetCall("call_pre_2_blocked"),
      readTargetCall("call_pre_3_blocked"),
    ]),
    createToolCallStep(
      makeEditToolCallFromOptions({
        id: "call_real_edit",
        path: "target.txt",
        oldText: "BEFORE",
        newText: "AFTER",
      }),
    ),
    createToolCallStep(readTargetCall("call_post_3")),
    createToolCallStep(readTargetCall("call_post_4")),
    createToolCallStep(readTargetCall("call_post_5_blocked")),
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_positive_marker",
        path: "marker.txt",
        content: "VERIFIED_PROGRESS_OK\n",
      }),
    ),
    createTextReplyStep("PROGRESS_RESET_DONE"),
  ];
}

/** Asserts persisted JSONL contains an empty aborted assistant and no call. */
async function _assertPersistedAbortedAssistant(
  options: Readonly<{ fixture: CliFixture; blockedCallId: string }>,
): Promise<void> {
  const persisted = await readPersistedSessionRecords(options.fixture);
  expect(
    hasLeakedToolCall({
      records: persisted,
      toolCallId: options.blockedCallId,
    }),
  ).toBe(false);
  const persistedAssistant = persisted
    .filter((entry) => {
      const message = entry["message"];
      return (
        entry["type"] === "message" &&
        isRecord(message) &&
        message["role"] === "assistant"
      );
    })
    .at(-1)?.["message"];
  expect(persistedAssistant).toMatchObject({
    role: "assistant",
    content: [],
    stopReason: "aborted",
    errorMessage: "Request was aborted",
  });
}

describe("Magpie real-CLI loop detection guards", () => {
  it("stops a mixed batch on the third repetition block without running a later marker write or 4th request", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await Promise.all([
      writeFile(join(fixture.project, "seed.txt"), "seed-content\n", "utf8"),
      writeFile(join(fixture.project, "other.txt"), "other-content\n", "utf8"),
    ]);
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read seed.txt repeatedly.\n",
      handlers: { chat: createScriptedChatHandler(_buildMixedBatchSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.chatRequests).toHaveLength(3);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("repeated tool-call loop detected");
    expect(result.stderr).toContain("repetition_blocks=3, safety_blocks=0");
    expect(result.stderr).toContain("checks unverified");

    const events = parseJsonLines(result.stdout);
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_r1" }),
    ).toMatchObject({ isError: false });
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_r2" }),
    ).toMatchObject({ isError: false });
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_marker_blocked" }),
    ).toMatchObject({ isError: true });
  }, 30_000);

  it("does not clear repetition history after failed edits or identical rewrites", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "target.txt"), "ALPHA\n", "utf8");
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Attempt failing edits and identical rewrite.\n",
      handlers: { chat: createScriptedChatHandler(_buildUnchangedEditSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.chatRequests).toHaveLength(4);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("repeated tool-call loop detected");
    expect(result.stderr).toContain("repetition_blocks=3");
  }, 30_000);

  it("resets repetition history after a real verified edit so retries and a marker write succeed", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "target.txt"), "BEFORE\n", "utf8");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read, make a real edit, retry read, and write marker.\n",
      handlers: { chat: createScriptedChatHandler(_buildProgressResetSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(9);
    expect(await readFile(join(fixture.project, "target.txt"), "utf8")).toBe(
      "AFTER\n",
    );
    expect(await readFile(join(fixture.project, "marker.txt"), "utf8")).toBe(
      "VERIFIED_PROGRESS_OK\n",
    );

    const events = parseJsonLines(result.stdout);
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_pre_2_blocked" }),
    ).toMatchObject({ isError: true });
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_pre_3_blocked" }),
    ).toMatchObject({ isError: true });
    const postRead3 = findToolExecutionEnd({
      events,
      toolCallId: "call_post_3",
    });
    const postRead4 = findToolExecutionEnd({
      events,
      toolCallId: "call_post_4",
    });
    expect(postRead3).toMatchObject({ isError: false });
    expect(postRead4).toMatchObject({ isError: false });
    expect(readToolResultText(postRead3)).toContain("AFTER");
    expect(readToolResultText(postRead4)).toContain("AFTER");
    expect(
      findToolExecutionEnd({ events, toolCallId: "call_post_5_blocked" }),
    ).toMatchObject({ isError: true });
  }, 30_000);

  it("stops a repeating thinking stream without quoting reasoning or running a marker write", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Think and write marker.\n",
      handlers: {
        chat: createScriptedChatHandler([
          (req) => {
            return createGuardSseTurn({
              body: req.body,
              thinking: _THINKING_LOOP_UNIT.repeat(5),
              toolCall: makeWriteToolCallFromOptions({
                id: "call_thinking_marker",
                path: "marker.txt",
                content: "must-not-write\n",
              }),
            });
          },
        ]),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.chatRequests).toHaveLength(1);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("repeated assistant output detected");
    expect(result.stderr).not.toContain("SECRET_THINKING_LOOP_UNIT");
  }, 30_000);

  it("allows repeated short structural rows below period 64 and completes a marker write", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const shortRow = "| col1 | col2 | col3 | status=ok |\n";

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Emit short table rows then write marker.\n",
      handlers: {
        chat: createScriptedChatHandler([
          (req) => {
            return createGuardSseTurn({
              body: req.body,
              text: shortRow.repeat(40),
              toolCall: makeWriteToolCallFromOptions({
                id: "call_short_rows_marker",
                path: "marker.txt",
                content: "SHORT_ROWS_ALLOWED\n",
              }),
            });
          },
          (req) => {
            return createFollowUpTextResponse({
              body: req.body,
              text: "SHORT_ROWS_DONE",
            });
          },
        ]),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(await readFile(join(fixture.project, "marker.txt"), "utf8")).toBe(
      "SHORT_ROWS_ALLOWED\n",
    );
  }, 30_000);

  it("replaces a final-only assistant repeat with an empty persisted aborted message and skips tools", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const marker = join(fixture.project, "marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print"],
      input: "Trigger final-only repeat.\n",
      handlers: {
        chat: createScriptedChatHandler([
          (req) => {
            return createGuardSseTurn({
              body: req.body,
              text: _FINAL_ONLY_REPEAT_UNIT.repeat(3),
              toolCall: makeWriteToolCallFromOptions({
                id: "call_final_only_blocked",
                path: "marker.txt",
                content: "must-not-write\n",
              }),
            });
          },
        ]),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.chatRequests).toHaveLength(1);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("repeated assistant output detected");
    expect(result.stderr).not.toContain("FINAL_ONLY_REPEAT_PASSAGE");

    const events = parseJsonLines(result.stdout);
    expect(findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    });
    await _assertPersistedAbortedAssistant({
      fixture,
      blockedCallId: "call_final_only_blocked",
    });
  }, 30_000);
});
