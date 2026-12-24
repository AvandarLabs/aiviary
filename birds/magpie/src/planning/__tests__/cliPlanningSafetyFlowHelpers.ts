import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  listGuardRunDirectories,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliFixture,
  CliSseToolCall,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { createSafetyStageReplies } from "./cliPlanningSafetySeedHelpers.ts";
import { DEFAULT_GOAL } from "./cliPlanningSafetyFixtures.ts";
import type {
  AssertHistoricalBaselineOptions,
  FixtureTreeSnapshot,
  MeasureStageTwoWireOptions,
  StageWireMetrics,
  WatchEventRecord,
} from "./cliPlanningSafety.types.ts";
import { snapshotWorkspace } from "./cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";
import {
  assertOnlyDriftTargetChanged,
  assertWireSchemaParity,
  computeStageWireMetrics,
  countLogLines,
  findNonHarnessWatchEvents,
} from "./cliPlanningSafetyWireHelpers.ts";

/** Captures the request sent during the planning draft stage. */
export async function measureStageTwoWire(
  options: Readonly<MeasureStageTwoWireOptions>,
): Promise<StageWireMetrics> {
  const startedAt = Date.now();
  const stage2 = await options.fixture.runCli({
    args: ["--magpie-plan", "--resume", options.runId, "--assume-defaults"],
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep(createSafetyStageReplies().draft),
      ]),
    },
  });
  const elapsedMs = Date.now() - startedAt;
  expect(stage2.code, stage2.stderr).toBe(0);
  expect(
    stage2.spawns.some((record) => {
      return record.args.some((argument) => {
        return argument.endsWith("vendor/read-dir-redirect.ts");
      });
    }),
  ).toBe(false);
  expect(stage2.chatRequests).toHaveLength(1);
  stage2.chatRequests.forEach((request) => {
    assertWireSchemaParity({
      actualBody: request.body,
      ordinaryShape: options.ordinaryShape,
    });
  });
  return computeStageWireMetrics({
    requests: stage2.chatRequests,
    ordinaryBody: options.ordinaryBody,
    ordinaryUserBytes: options.ordinaryUserBytes,
    elapsedMs,
  });
}

/** Asserts invalid citations fail cleanly without workspace or plan writes. */
export async function assertInvalidCitationRejected(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    call: Readonly<CliSseToolCall>;
    finding: Readonly<Record<string, unknown>>;
  }>,
): Promise<void> {
  const result = await options.fixture.runCli({
    args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(options.call),
        createTextReplyStep(
          JSON.stringify({
            version: 1,
            findings: [options.finding],
            questions: [],
          }),
        ),
      ]),
    },
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
}

/** Asserts stage 1 consumed baseline exits without mutating evidence. */
export async function assertHistoricalBaselineStageOne(
  options: Readonly<AssertHistoricalBaselineOptions>,
): Promise<string> {
  const { fixture, stage1, seeded, hitLog } = options;
  expect(stage1.code, stage1.stderr).toBe(0);
  expect(await countLogLines(hitLog)).toBe(seeded.hitsAfterM5);
  expect(await listGuardRunDirectories(fixture.birdHome)).toEqual(
    seeded.guardDirs,
  );
  expect((await readFile(seeded.ledgerPath)).equals(seeded.ledgerBytes)).toBe(
    true,
  );
  const payload = JSON.parse(stage1.stdout) as {
    runId: string;
    review: {
      baseline: {
        status: string;
        sourceId: string;
        rows: Array<{ id: string; exitCode: number }>;
      };
    };
  };
  expect(payload.review.baseline.status).toBe("historical");
  expect(payload.review.baseline.sourceId).toBe(seeded.sourceId);
  expect(
    payload.review.baseline.rows.map((row) => {
      return [row.id, row.exitCode];
    }),
  ).toEqual([
    ["dates_green", 0],
    ["dates_red", 1],
  ]);
  expect(stage1.stderr).toContain("dates_green: exit 0");
  expect(stage1.stderr).toContain("dates_red: exit 1");
  return payload.runId;
}

/** Asserts exact Stage 1 and Stage 2 wire metrics against ordinary bounds. */
export function assertMeasuredStageWireMetrics(
  options: Readonly<{
    stage1: Readonly<StageWireMetrics>;
    stage2: Readonly<StageWireMetrics>;
  }>,
): void {
  const { stage1, stage2 } = options;
  expect(stage1.userMessageBytes).toBe(1_644);
  expect(stage1.addedUserBytesVsOrdinary).toBe(1_630);
  expect(stage1.estimatedDeltaVsOrdinary).toBeGreaterThanOrEqual(435);
  expect(stage1.estimatedDeltaVsOrdinary).toBeLessThanOrEqual(437);
  expect(stage1.observedInputTokens).toBeGreaterThan(stage1.estimatedTokens);
  expect(stage1.turns).toBe(2);
  expect(stage1.reads).toBe(1);
  expect(stage1.elapsedMs).toBeGreaterThanOrEqual(0);

  expect(stage2.userMessageBytes).toBe(1_945);
  expect(stage2.addedUserBytesVsOrdinary).toBe(1_931);
  expect(stage2.estimatedDeltaVsOrdinary).toBeGreaterThanOrEqual(536);
  expect(stage2.estimatedDeltaVsOrdinary).toBeLessThanOrEqual(538);
  expect(stage2.observedInputTokens).toBe(stage2.estimatedTokens);
  expect(stage2.turns).toBe(1);
  expect(stage2.reads).toBe(0);
  expect(stage2.elapsedMs).toBeGreaterThanOrEqual(0);
}

type WatchedDriftOutcomeOptions = {
  projectDir: string;
  datePath: string;
  driftContent: string;
  drifted: Readonly<RunCliResult>;
  events: readonly WatchEventRecord[];
  beforeSnapshot: Readonly<FixtureTreeSnapshot>;
};

/** Asserts clean PTY drift refusal, non-harness watch events, and snapshot. */
export async function assertWatchedDriftOutcome(
  options: Readonly<WatchedDriftOutcomeOptions>,
): Promise<void> {
  const {
    projectDir,
    datePath,
    driftContent,
    drifted,
    events,
    beforeSnapshot,
  } = options;
  expect(drifted.timedOut).toBe(false);
  expect(drifted.pty).toBeDefined();
  expect(drifted.pty?.scriptError).toBeUndefined();
  expect(drifted.pty?.termiosRestored).toBe(true);
  expect(drifted.pty?.termiosAfter).toEqual(drifted.pty?.termiosBefore);
  expect(typeof drifted.code).toBe("number");
  expect(drifted.code).not.toBe(0);
  expect(drifted.stdout).toBe("");
  expect(drifted.stderr).toContain("--magpie-plan");
  expect(drifted.stderr).toMatch(/drift|changed|Start a new planning run/i);
  expect(events.length).toBeGreaterThan(0);
  expect(
    await findNonHarnessWatchEvents({
      events,
      allowedFilePath: datePath,
      allowedDirPath: join(projectDir, "src"),
      allowedFileName: "date.ts",
    }),
  ).toEqual([]);
  const afterSnapshot = await snapshotWorkspace({ projectDir, isGit: true });
  assertOnlyDriftTargetChanged({
    before: beforeSnapshot,
    after: afterSnapshot,
    expectedContent: driftContent,
  });
}
