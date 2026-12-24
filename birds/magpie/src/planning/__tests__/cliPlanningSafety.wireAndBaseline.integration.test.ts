import { randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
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
import { DEFAULT_GOAL, safetyFixtures } from "./cliPlanningSafetyFixtures.ts";
import {
  buildDraftJson,
  buildStandardZeroQuestionsJson,
} from "./cliPlanningTestHelpers.ts";
import { snapshotWorkspace } from "./cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";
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

/** Encodes one PNG chunk with its standard length and CRC fields. */
function _createPngChunk(type: string, bytes: Buffer): Buffer {
  const chunk = Buffer.alloc(bytes.length + 12);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(type, 4, "ascii");
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

/** Creates a roughly 2 MiB PNG small enough to bypass stock image resizing. */
function _createNoisePng(): Buffer {
  const side = 840;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Array.from({ length: side }, () => {
    return Buffer.concat([Buffer.from([0]), randomBytes(side * 3)]);
  });
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    _createPngChunk("IHDR", header),
    _createPngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    _createPngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Reads an unsupported image before text and completes both plan stages. */
function _createPinnedReadChatHandler(): ReturnType<
  typeof createScriptedChatHandler
> {
  return createScriptedChatHandler([
    createToolBatchStep([
      makeReadToolCallFromOptions({
        id: "call_cli_pinned_png",
        path: "assets/pixel.png",
      }),
    ]),
    createToolBatchStep([
      makeReadToolCallFromOptions({
        id: "call_cli_pinned_text",
        path: "src/date.ts",
      }),
    ]),
    createTextReplyStep(buildStandardZeroQuestionsJson()),
    createTextReplyStep(
      buildDraftJson({ goal: DEFAULT_GOAL, useDatesCheck: false }),
    ),
  ]);
}

/** Confirms the next model request contains the image's text note. */
function _expectImageReadNote(result: Readonly<RunCliResult>): void {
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
}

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

  it("omits unsupported large PNG bytes so a spawned planning child can finish with a grounded text read", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await mkdir(join(fixture.project, "assets"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    const noisePng = _createNoisePng();
    expect(noisePng.length).toBeGreaterThan(2 * 1024 * 1024);
    await writeFile(join(fixture.project, "assets", "pixel.png"), noisePng);
    const beforeSnapshot = await snapshotWorkspace({
      projectDir: fixture.project,
      isGit: false,
    });

    const result = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      handlers: {
        chat: _createPinnedReadChatHandler(),
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "pending" });
    _expectImageReadNote(result);
    expect(
      await snapshotWorkspace({ projectDir: fixture.project, isGit: false }),
    ).toEqual(beforeSnapshot);
  }, 60_000);
});
