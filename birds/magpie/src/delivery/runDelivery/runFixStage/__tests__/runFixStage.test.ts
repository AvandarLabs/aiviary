import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { CheckResult } from "../../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { createStep } from "../../../__tests__/buildRecordTestHelpers.ts";
import { openBuildConversation } from "../../../conversation/openBuildConversation.ts";
import { runStep } from "../../../runStep/runStep.ts";
import type { StepResult } from "../../../runStep/runStep.types.ts";
import { LOOP_END_REASONS } from "../../../schedule/reviewLoopHelpers/reviewLoopHelpers.ts";
import { undoFix } from "../../../undo/undoFix.ts";
import {
  FAKE_CONVERSATION,
  createCheckResult,
  createFixHarness,
  getLatestFindings,
  mockFix,
} from "./runFixStageTestHelpers.ts";

vi.mock("../../../conversation/openBuildConversation.ts");
vi.mock("../../../runStep/runStep.ts");
vi.mock("../../../undo/undoFix.ts");

beforeEach(() => {
  vi.mocked(openBuildConversation).mockResolvedValue(FAKE_CONVERSATION);
  vi.mocked(FAKE_CONVERSATION.close).mockResolvedValue(undefined);
  vi.mocked(undoFix).mockResolvedValue({ ok: true, copiesDirectory: "/copy" });
});

afterEach(async () => {
  vi.resetAllMocks();
  await cleanupCheckpointTestFixtures();
});

describe("runFixStage", () => {
  it("keeps a verified fix", async () => {
    const harness = await createFixHarness();
    mockFix({
      harness,
      fix: { outcome: "verified", content: "return date\n" },
    });
    await harness.run();

    expect(getLatestFindings(harness.context)).toMatchObject([
      { status: "fixed" },
      { status: "reproduced" },
    ]);
    expect(undoFix).not.toHaveBeenCalled();
    expect(FAKE_CONVERSATION.close).toHaveBeenCalled();
    expect(harness.lines.join("\n")).toMatch(/fix of R1F1 was kept/);
    const [request] = vi.mocked(runStep).mock.calls[0] ?? [];
    expect(request).toMatchObject({
      label: "fix R1F1",
      kind: "model",
      requiresFailing: "fix-R1F1",
    });
    expect(request?.message).toContain("no longer available");
  });

  it("does not repeat a fix that was verified before a crash", async () => {
    const harness = await createFixHarness();
    await harness.context.save((record) => {
      const step = createStep({
        stepNumber: 9,
        label: "fix R1F1",
        kind: "model",
        outcome: "verified",
      });
      return { ...record, steps: [...record.steps, step] };
    });
    await harness.run();
    expect(getLatestFindings(harness.context)[0]?.status).toBe("fixed");
    expect(runStep).not.toHaveBeenCalled();
  });

  it("changes nothing if the command passes before the fix", async () => {
    const harness = await createFixHarness();
    const reason = "Check fix-R1F1 did not fail before the fix (exit 0).";
    mockFix({
      harness,
      fix: { outcome: "not-reproduced", result: { reason } },
    });
    await harness.run();
    expect(getLatestFindings(harness.context)[0]).toMatchObject({
      status: "unverified",
      reason,
    });
    expect(undoFix).not.toHaveBeenCalled();
  });

  it("says that partial work may have repaired the problem", async () => {
    const step = createStep({
      stepNumber: 8,
      label: "fix R1F1",
      kind: "model",
      outcome: "stopped",
    });
    const harness = await createFixHarness({ overrides: { steps: [step] } });
    mockFix({ harness, fix: { outcome: "not-reproduced" } });
    await harness.run();
    expect(getLatestFindings(harness.context)[0]).toMatchObject({
      status: "unverified",
      reason: expect.stringMatching(/may have repaired it.*is kept/),
    });
  });

  it("does not call a check failed whose output was lost", async () => {
    const harness = await createFixHarness();
    mockFix({
      harness,
      fix: {
        outcome: "unverified",
        content: "return date\n",
        result: {
          evidence: {
            results: [
              createCheckResult({
                spill: { status: "lost" } as CheckResult["spill"],
              }),
            ],
          } as StepResult["evidence"],
        },
      },
    });
    await harness.run();
    const reason = getLatestFindings(harness.context)[0]?.reason;
    expect(reason).toMatch(/passed after the fix, but their output was lost/);
    expect(reason).not.toMatch(/did not pass/);
    expect(undoFix).toHaveBeenCalledTimes(1);
  });

  it("does not blame checks that ran only before the fix", async () => {
    const harness = await createFixHarness();
    mockFix({
      harness,
      fix: {
        outcome: "unverified",
        exitCode: 1,
        result: { reason: "The model's answer ended early." },
      },
    });
    await harness.run();
    expect(getLatestFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(/could not be checked.*ended early/),
    });
    expect(undoFix).not.toHaveBeenCalled();
    expect(harness.lines.join("\n")).toMatch(/left no changes/);
  });

  it.each(["wall-time", "turn-limit", "unchanged-turns"] as const)(
    "ends the review after a %s stop",
    async (guardStop) => {
      const harness = await createFixHarness();
      const { context } = harness;
      mockFix({
        harness,
        fix: {
          outcome: "stopped",
          content: "half\n",
          result: { guardStop, reason: "budget exhausted" },
        },
      });
      vi.mocked(undoFix).mockImplementationOnce(async () => {
        // A crash during the undo must not start the second fix later.
        expect(context.getBuild().record.rounds[0]).toMatchObject({
          status: "ended",
          endReason: LOOP_END_REASONS.guardBudget,
        });
        return { ok: true, copiesDirectory: "/copy" };
      });
      await harness.run();
      expect(getLatestFindings(context)).toMatchObject([
        { status: "open", reason: expect.stringContaining("exhausted") },
        { status: "open", reason: expect.stringContaining("No fix was tried") },
      ]);
    },
  );

  it.each(["tool-repetition", "assistant-repetition"] as const)(
    "goes on with the next finding after a %s stop",
    async (guardStop) => {
      const harness = await createFixHarness();
      mockFix({
        harness,
        fix: {
          outcome: "stopped",
          content: "half\n",
          result: { guardStop, reason: "loop" },
        },
      });
      await harness.run();
      expect(undoFix).toHaveBeenCalledTimes(1);
      expect(harness.context.getBuild().record.rounds[0]?.status).toBe("open");
      expect(getLatestFindings(harness.context)).toMatchObject([
        { status: "open" },
        { status: "reproduced" },
      ]);
    },
  );

  it("says that the checks of a rejected fix changed files", async () => {
    const harness = await createFixHarness();
    mockFix({
      harness,
      fix: {
        outcome: "unverified",
        content: "return date\n",
        result: {
          evidence: {
            results: [createCheckResult({})],
            isTreeStable: false,
          } as StepResult["evidence"],
        },
      },
    });
    await harness.run();
    expect(undoFix).toHaveBeenCalledTimes(1);
    expect(getLatestFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(/Files changed while its checks ran/),
    });
  });
});
