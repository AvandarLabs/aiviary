import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  GUARD_RUN_ID,
  createFinding,
  createRound,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../../../conversation/openBuildConversation.ts";
import type { FindingRecord } from "../../../records/delivery.types.ts";
import { createReviewContext } from "../../../review/__tests__/reviewTestHelpers.ts";
import type { DeliveryContext } from "../../../runStep/runStep.types.ts";
import { findNextStage } from "../../../schedule/findNextStage/findNextStage.ts";
import { LOOP_END_REASONS } from "../../../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import { readBuild } from "../../../store/storeHelpers/storeHelpers.ts";
import { captureTreeState } from "../../../treeState/treeStateHelpers.ts";
import { undoFix } from "../../../undo/undoFix.ts";
import { runFixStage } from "../runFixStage.ts";

vi.mock("../../../conversation/openBuildConversation.ts");
vi.mock("../../../undo/undoFix.ts");

afterEach(async () => {
  vi.resetAllMocks();
  await cleanupCheckpointTestFixtures();
});

/** Lets a process die as soon as it has saved the step of a fix. */
function _dieAfterFixStep(context: DeliveryContext): DeliveryContext {
  return {
    ...context,
    save: async (update) => {
      const hasFixStep = context.getBuild().record.steps.some((step) => {
        return step.label === "fix R1F1";
      });
      if (hasFixStep) {
        throw new Error("The process is gone.");
      }
      await context.save(update);
    },
  };
}

/** Creates a build child whose fix writes a file and runs out of time. */
function _createSlowChild(
  options: Readonly<{ cwd: string; buildId: string }>,
): BuildConversation {
  const { cwd, buildId } = options;
  const nonce = "a".repeat(32);
  return {
    nonce,
    close: async () => {
      return undefined;
    },
    sendStep: async ({ stepNumber }) => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/date.ts"), "rejected\n");
      return {
        phase: "settled",
        buildId,
        nonce,
        cwd,
        stepNumber,
        outcome: "stopped",
        guardStop: "wall-time",
        guardRunId: GUARD_RUN_ID,
        reason: "The time budget is used up.",
      };
    },
  };
}

describe("a crash right after a rejected fix", () => {
  it("loses neither the undo nor the end of the review", async () => {
    const findings = [
      createFinding({ id: "R1F1", status: "reproduced" }),
      createFinding({ id: "R1F2", status: "reproduced" }),
    ];
    const round = createRound({ findings });
    const { cwd, context } = await createReviewContext({
      overrides: { rounds: [round] },
    });
    const { scope } = context;
    const before = await captureTreeState({ scope });
    await context.save((record) => {
      return { ...record, savedTree: before };
    });
    const { buildId } = context.getBuild().record;
    vi.mocked(openBuildConversation).mockResolvedValue(
      _createSlowChild({ cwd, buildId }),
    );
    vi.mocked(undoFix).mockRejectedValue(new Error("The process is gone."));
    await expect(
      runFixStage({
        context: _dieAfterFixStep(context),
        round,
        finding: findings[0] as FindingRecord,
      }),
    ).rejects.toThrow("The process is gone.");

    const { record } = await readBuild({ scope, buildId });
    expect(record.steps.at(-1)?.label).toBe("fix R1F1");
    expect(record.pendingUndo).toEqual({
      findingId: "R1F1",
      guardRunId: GUARD_RUN_ID,
      before,
      after: await captureTreeState({ scope }),
    });
    expect(record.rounds).toMatchObject([
      {
        status: "ended",
        endReason: LOOP_END_REASONS.guardBudget,
        findings: [{ status: "open" }, { status: "open" }],
      },
    ]);
    expect(findNextStage(record)).toEqual({ kind: "undo", findingId: "R1F1" });
  });
});
