import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  GUARD_RUN_ID,
  createStep,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import { openBuildConversation } from "../../../conversation/openBuildConversation.ts";
import { BuildStopError } from "../../../runStep/buildStopError.ts";
import type { StepResult } from "../../../runStep/runStep.types.ts";
import { undoFix } from "../../../undo/undoFix.ts";
import { finishPendingUndo } from "../../undoRejectedFix.ts";
import {
  FAKE_CONVERSATION,
  createCheckResult,
  createFixHarness,
  mockFix,
  getLatestFindings,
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
  it("saves an undo before it starts and clears it afterwards", async () => {
    const harness = await createFixHarness();
    const { context, before } = harness;
    mockFix({
      harness,
      fix: {
        outcome: "failed",
        content: "broken\n",
        exitCode: 2,
        result: {
          evidence: {
            results: [createCheckResult({ exitCode: 2 })],
          } as StepResult["evidence"],
        },
      },
    });
    vi.mocked(undoFix).mockImplementationOnce(async ({ pending }) => {
      const { record } = context.getBuild();
      expect(record.pendingUndo).toEqual(pending);
      expect(record.savedTree).toEqual(pending.after);
      expect(pending).toMatchObject({
        findingId: "R1F1",
        guardRunId: GUARD_RUN_ID,
        before,
      });
      expect(pending.after).not.toEqual(before);
      return { ok: true, copiesDirectory: "/copy" };
    });
    await harness.run();

    const { record } = context.getBuild();
    expect(record.pendingUndo).toBeUndefined();
    expect(record).toMatchObject({ savedTree: before, isTreeSaved: true });
    expect(getLatestFindings(context)).toMatchObject([
      { status: "open", reason: expect.stringContaining("types (exit 2)") },
      { status: "reproduced" },
    ]);
    expect(harness.lines.join("\n")).toMatch(/R1F1 was undone.*\/copy/);
  });

  it("stops without an undo if nobody judged the fix", async () => {
    const harness = await createFixHarness();
    mockFix({
      harness,
      fix: {
        outcome: "stopped",
        content: "half\n",
        result: { reason: "The run was aborted." },
      },
    });
    await expect(harness.run()).rejects.toMatchObject({
      name: "BuildStopError",
      stop: { stage: "fix R1F1" },
    });
    expect(undoFix).not.toHaveBeenCalled();
    expect(getLatestFindings(harness.context)[0]?.status).toBe("reproduced");
    expect(harness.context.getBuild().record.pendingUndo).toBeUndefined();
  });

  it("shows the files of a rejected fix that has no snapshot", async () => {
    const harness = await createFixHarness();
    const { context, before } = harness;
    mockFix({
      harness,
      fix: {
        outcome: "failed",
        content: "broken\n",
        guardRunId: undefined,
      },
    });
    await expect(harness.run()).rejects.toMatchObject({
      stop: {
        stage: "fix R1F1",
        reason: expect.stringMatching(/cannot undo.*no snapshot/),
      },
    });
    expect(undoFix).not.toHaveBeenCalled();
    // A resume finds the difference and asks about it.
    expect(context.getBuild().record).toMatchObject({
      savedTree: before,
      isTreeSaved: false,
    });
  });

  it("says that an interrupted try left files behind", async () => {
    const step = createStep({
      stepNumber: 8,
      label: "fix R1F1",
      kind: "model",
      outcome: "stopped",
      changes: [{ path: "src/date.ts", change: "changed" }],
    });
    const harness = await createFixHarness({ overrides: { steps: [step] } });
    mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
    await harness.run();
    expect(getLatestFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(
        /undo does not cover.*earlier, interrupted try/,
      ),
    });
  });

  it("finishes an undo that a signal interrupts", async () => {
    const controller = new AbortController();
    const harness = await createFixHarness({ signal: controller.signal });
    mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
    vi.mocked(undoFix).mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, copiesDirectory: "/copy" };
    });
    await harness.run();
    expect(harness.context.getBuild().record).toMatchObject({
      savedTree: harness.before,
      isTreeSaved: true,
    });
    expect(getLatestFindings(harness.context)[0]?.status).toBe("open");
  });
});

describe("finishPendingUndo", () => {
  it("keeps a failed undo pending, and finishes it when asked again", async () => {
    const harness = await createFixHarness();
    const { context, before } = harness;
    mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
    vi.mocked(undoFix).mockResolvedValueOnce({
      ok: false,
      reason: "The snapshot is damaged.",
      manualSteps: ["Put back src/date.ts.", "Save the rest."],
    });
    const stopError = await harness.run().catch((error: unknown) => {
      return error;
    });

    expect(stopError).toBeInstanceOf(BuildStopError);
    expect(stopError).toMatchObject({
      guardRunId: GUARD_RUN_ID,
      stop: {
        stage: "undo R1F1",
        reason: expect.stringContaining("The snapshot is damaged."),
        fix: expect.stringMatching(
          /^Put back src\/date\.ts\.\nSave the rest\.\nResume the build with/,
        ),
      },
    });
    expect(context.getBuild().record.pendingUndo).toBeDefined();

    await finishPendingUndo(context);
    const { record } = context.getBuild();
    expect(record.pendingUndo).toBeUndefined();
    expect(record).toMatchObject({ savedTree: before, isTreeSaved: true });
    await finishPendingUndo(context);
    expect(undoFix).toHaveBeenCalledTimes(2);
  });
});
