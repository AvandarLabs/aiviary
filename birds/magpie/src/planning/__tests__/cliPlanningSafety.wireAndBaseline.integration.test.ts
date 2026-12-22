import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createTrackedFixture,
  isRecord,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { cleanupCheckpointTestFixtures } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { RunCliResult } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readChatMessageText } from "./cliPlanningSafetyAssertHelpers.ts";
import {
  assertHistoricalBaselineStageOne,
  assertMeasuredStageWireMetrics,
  measureStageTwoWire,
} from "./cliPlanningSafetyFlowHelpers.ts";
import {
  DEFAULT_GOAL,
  TINY_PNG_RED,
  safetyFixtures,
} from "./cliPlanningSafetyTestTypes.ts";
import { snapshotWorkspace } from "./cliPlanningSafetyWatchHelpers.ts";
import {
  assertWireSchemaParity,
  computeStageWireMetrics,
  countLogLines,
  createOneQuestionFullExploreHandler,
  extractWireShape,
  makeCountedCheckCommand,
  seedRealM5Baseline,
} from "./cliPlanningSafetyWireHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(safetyFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("magpie --magpie-plan historical baseline, wire parity, and pinned reads", () => {
  it("consumes real M5 baseline history without re-running checks and refuses mutated ledgers between stages", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    const hitLog = join(fixture.root, "m5-check-hits.log");
    const checksJson = JSON.stringify([
      {
        id: "dates_green",
        command: makeCountedCheckCommand({ hitLog, shouldPass: true }),
      },
      {
        id: "dates_red",
        command: makeCountedCheckCommand({ hitLog, shouldPass: false }),
      },
    ]);
    const seeded = await seedRealM5Baseline({ fixture, checksJson, hitLog });
    const stage1 = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        DEFAULT_GOAL,
        "--depth",
        "full",
        "--magpie-checks",
        checksJson,
        "--baseline-run",
        seeded.sourceId,
      ],
      handlers: { chat: createOneQuestionFullExploreHandler("call_m5_read") },
    });
    const runId = await assertHistoricalBaselineStageOne({
      fixture,
      stage1,
      seeded,
      hitLog,
    });
    await writeFile(
      seeded.ledgerPath,
      `${seeded.ledgerBytes.toString("utf8")}\n`,
      "utf8",
    );
    const mutated = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId, "--assume-defaults"],
      handlers: { chat: createScriptedChatHandler([]) },
    });
    expect(mutated.code).not.toBe(0);
    expect(mutated.stdout).toBe("");
    expect(mutated.chatRequests).toHaveLength(0);
    expect(await countLogLines(hitLog)).toBe(seeded.hitsAfterM5);
    await expect(
      stat(join(fixture.birdHome, "plans", runId, "draft.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("preserves exact ordinary system prompt and ordered tools schemas on both planning stages and records stage wire metrics", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    const ordinary = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(ordinary.code, ordinary.stderr).toBe(0);
    const hasReadDirExtension = (spawns: RunCliResult["spawns"]): boolean => {
      return spawns.some((record) => {
        return record.args.some((argument) => {
          return argument.endsWith("vendor/read-dir-redirect.ts");
        });
      });
    };
    expect(hasReadDirExtension(ordinary.spawns)).toBe(true);
    const ordinaryBody = ordinary.chatRequests[0]?.body;
    const ordinaryShape = extractWireShape(ordinaryBody);
    const ordinaryUserBytes = Buffer.byteLength(
      ordinaryShape.firstUserText,
      "utf8",
    );
    expect(ordinaryUserBytes).toBe(14);

    const stage1StartedAt = Date.now();
    const stage1 = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        DEFAULT_GOAL,
        "--depth",
        "full",
        "--magpie-checks",
        '[{"id":"dates","command":"pnpm test dates"}]',
      ],
      handlers: {
        chat: createOneQuestionFullExploreHandler("call_wire_read"),
      },
    });
    const stage1ElapsedMs = Date.now() - stage1StartedAt;
    expect(stage1.code, stage1.stderr).toBe(0);
    expect(hasReadDirExtension(stage1.spawns)).toBe(false);
    expect(stage1.chatRequests).toHaveLength(2);
    stage1.chatRequests.forEach((request) => {
      assertWireSchemaParity({
        actualBody: request.body,
        ordinaryShape,
      });
    });
    const stage1Metrics = computeStageWireMetrics({
      requests: stage1.chatRequests,
      ordinaryBody,
      ordinaryUserBytes,
      elapsedMs: stage1ElapsedMs,
    });
    const runId = (JSON.parse(stage1.stdout) as { runId: string }).runId;
    const stage2Metrics = await measureStageTwoWire({
      fixture,
      runId,
      ordinaryBody,
      ordinaryUserBytes,
      ordinaryShape,
    });
    assertMeasuredStageWireMetrics({
      stage1: stage1Metrics,
      stage2: stage2Metrics,
    });
  }, 60_000);

  it("reads real text and PNG image files via handle-pinned stock read in a spawned planning child without mutating workspace", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await mkdir(join(fixture.project, "assets"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    await writeFile(join(fixture.project, "assets", "pixel.png"), TINY_PNG_RED);
    const beforeSnapshot = await snapshotWorkspace({
      projectDir: fixture.project,
      isGit: false,
    });

    const result = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      handlers: {
        chat: createScriptedChatHandler([
          createToolBatchStep([
            makeReadToolCallFromOptions({
              id: "call_cli_pinned_text",
              path: "src/date.ts",
            }),
            makeReadToolCallFromOptions({
              id: "call_cli_pinned_png",
              path: "assets/pixel.png",
            }),
          ]),
          createTextReplyStep(
            JSON.stringify({
              version: 1,
              findings: [
                {
                  observation: "Date parser returns null on line 1.",
                  path: "src/date.ts",
                  line: 1,
                  excerpt: "return null",
                },
              ],
              questions: [],
            }),
          ),
          createTextReplyStep(
            JSON.stringify({
              version: 1,
              spec: {
                goal: DEFAULT_GOAL,
                criteria: [{ id: "C1", statement: "Reject Feb 30." }],
                exclusions: ["No timezone parsing."],
              },
              plan: {
                tasks: [
                  {
                    id: "T1",
                    action: "Validate dates in src/date.ts.",
                    files: ["src/date.ts"],
                    links: [
                      {
                        criterionId: "C1",
                        manual: {
                          steps: "Inspect src/date.ts.",
                          expected: "Invalid dates are rejected.",
                        },
                      },
                    ],
                  },
                ],
              },
            }),
          ),
        ]),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "pending" });
    const secondRequestRecord = isRecord(result.chatRequests[1]?.body)
      ? result.chatRequests[1]?.body
      : {};
    const messages = Array.isArray(secondRequestRecord["messages"])
      ? secondRequestRecord["messages"].filter(isRecord)
      : [];
    const imageToolMessage = messages.find((message) => {
      return (
        message["role"] === "tool" &&
        message["tool_call_id"] === "call_cli_pinned_png"
      );
    });
    expect(readChatMessageText(imageToolMessage)).toContain(
      "Read image file [image/png]",
    );
    expect(
      await snapshotWorkspace({ projectDir: fixture.project, isGit: false }),
    ).toEqual(beforeSnapshot);
  }, 60_000);
});
