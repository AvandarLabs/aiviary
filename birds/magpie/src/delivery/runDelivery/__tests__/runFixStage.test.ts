import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { CheckResult } from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  GUARD_RUN_ID,
  createFinding,
  createRound,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../../conversation/openBuildConversation.ts";
import type {
  BuildRecord,
  FindingRecord,
  StepOutcome,
  TreeState,
} from "../../records/delivery.types.ts";
import { createReviewContext } from "../../review/__tests__/reviewTestHelpers.ts";
import { BuildStopError } from "../../runStep/buildStopError.ts";
import { runStep } from "../../runStep/runStep.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { LOOP_END_REASONS } from "../../schedule/reviewLoopHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { undoFix } from "../../undo/undoFix.ts";
import { runFixStage } from "../runFixStage.ts";
import { finishPendingUndo } from "../undoRejectedFix.ts";

vi.mock("../../conversation/openBuildConversation.ts");
vi.mock("../../runStep/runStep.ts");
vi.mock("../../undo/undoFix.ts");

const _CONVERSATION: BuildConversation = {
  nonce: "a".repeat(32),
  sendStep: vi.fn(),
  close: vi.fn(),
};

/** What the scripted fix does to the project and how it ends. */
type FakeFix = {
  outcome: StepOutcome;
  /** New content of `src/date.ts`. Without it the fix changes nothing. */
  content?: string;
  result?: Partial<Omit<StepResult, "step">>;
  exitCode?: number;
  /** Run with the snapshot of the step. `undefined` means that it has none. */
  guardRunId?: string | undefined;
};

type FixHarness = {
  cwd: string;
  context: DeliveryContext;
  lines: string[];
  before: TreeState;
  run: () => Promise<void>;
};

/** Creates one check result after the model's work. */
function _createCheckResult(
  overrides: Readonly<Partial<CheckResult>>,
): CheckResult {
  return {
    id: "types",
    phase: "completion",
    attempt: 0,
    exitCode: 0,
    spill: { status: "stored" },
    ...overrides,
  } as CheckResult;
}

/** Creates a build that has two reproduced findings, and fixes the first. */
async function _createHarness(
  options: Readonly<{
    signal?: AbortSignal;
    overrides?: Partial<BuildRecord>;
  }> = {},
): Promise<FixHarness> {
  const findings = [
    createFinding({ id: "R1F1", status: "reproduced" }),
    createFinding({ id: "R1F2", status: "reproduced" }),
  ];
  const round = createRound({ findings });
  const { signal, overrides } = options;
  const { cwd, context, lines } = await createReviewContext({
    signal,
    overrides: { rounds: [round], ...overrides },
  });
  const before = await captureTreeState({ scope: context.scope });
  await context.save((record) => {
    return { ...record, savedTree: before, isTreeSaved: true };
  });
  const finding = findings[0] as FindingRecord;
  return {
    cwd,
    context,
    lines,
    before,
    run: () => {
      return runFixStage({ context, round, finding });
    },
  };
}

/** Makes the next step end like a scripted fix, and saves it like a real one. */
function _mockFix(
  options: Readonly<{ harness: Readonly<FixHarness>; fix: Readonly<FakeFix> }>,
): void {
  const { harness, fix } = options;
  const { cwd } = harness;
  vi.mocked(runStep).mockImplementationOnce(async (request) => {
    const { context, label, completeRecord } = request;
    const before = await captureTreeState({ scope: context.scope });
    if (fix.content !== undefined) {
      await writeFile(join(cwd, "src/date.ts"), fix.content);
    }
    const step = createStep({
      stepNumber: 9,
      label,
      kind: "model",
      outcome: fix.outcome,
      guardRunId: "guardRunId" in fix ? fix.guardRunId : GUARD_RUN_ID,
      rows: [{ id: "types", exitCode: fix.exitCode ?? 0 }],
    });
    const result: StepResult = { step, ...fix.result };
    const after = await captureTreeState({ scope: context.scope });
    await context.save((current) => {
      const steps = [...current.steps, step];
      const record = { ...current, steps, savedTree: after };
      return completeRecord?.({ record, result, before, after }) ?? record;
    });
    return result;
  });
}

/** Returns the findings of the latest round. */
function _getFindings(context: DeliveryContext): FindingRecord[] {
  return context.getBuild().record.rounds.at(-1)?.findings ?? [];
}

beforeEach(() => {
  vi.mocked(openBuildConversation).mockResolvedValue(_CONVERSATION);
  vi.mocked(_CONVERSATION.close).mockResolvedValue(undefined);
  vi.mocked(undoFix).mockResolvedValue({ ok: true, copiesDirectory: "/copy" });
});

afterEach(async () => {
  vi.resetAllMocks();
  await cleanupCheckpointTestFixtures();
});

describe("runFixStage", () => {
  it("keeps a verified fix", async () => {
    const harness = await _createHarness();
    _mockFix({
      harness,
      fix: { outcome: "verified", content: "return date\n" },
    });
    await harness.run();

    expect(_getFindings(harness.context)).toMatchObject([
      { status: "fixed" },
      { status: "reproduced" },
    ]);
    expect(undoFix).not.toHaveBeenCalled();
    expect(_CONVERSATION.close).toHaveBeenCalled();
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
    const harness = await _createHarness();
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
    expect(_getFindings(harness.context)[0]?.status).toBe("fixed");
    expect(runStep).not.toHaveBeenCalled();
  });

  it("changes nothing if the command passes before the fix", async () => {
    const harness = await _createHarness();
    const reason = "Check fix-R1F1 did not fail before the fix (exit 0).";
    _mockFix({
      harness,
      fix: { outcome: "not-reproduced", result: { reason } },
    });
    await harness.run();
    expect(_getFindings(harness.context)[0]).toMatchObject({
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
    const harness = await _createHarness({ overrides: { steps: [step] } });
    _mockFix({ harness, fix: { outcome: "not-reproduced" } });
    await harness.run();
    expect(_getFindings(harness.context)[0]).toMatchObject({
      status: "unverified",
      reason: expect.stringMatching(/may have repaired it.*is kept/),
    });
  });

  it("saves an undo before it starts and clears it afterwards", async () => {
    const harness = await _createHarness();
    const { context, before } = harness;
    _mockFix({
      harness,
      fix: {
        outcome: "failed",
        content: "broken\n",
        exitCode: 2,
        result: {
          evidence: {
            results: [_createCheckResult({ exitCode: 2 })],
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
    expect(_getFindings(context)).toMatchObject([
      { status: "open", reason: expect.stringContaining("types (exit 2)") },
      { status: "reproduced" },
    ]);
    expect(harness.lines.join("\n")).toMatch(/R1F1 was undone.*\/copy/);
  });

  it("does not call a check failed whose output was lost", async () => {
    const harness = await _createHarness();
    _mockFix({
      harness,
      fix: {
        outcome: "unverified",
        content: "return date\n",
        result: {
          evidence: {
            results: [
              _createCheckResult({
                spill: { status: "lost" } as CheckResult["spill"],
              }),
            ],
          } as StepResult["evidence"],
        },
      },
    });
    await harness.run();
    const reason = _getFindings(harness.context)[0]?.reason;
    expect(reason).toMatch(/passed after the fix, but their output was lost/);
    expect(reason).not.toMatch(/did not pass/);
    expect(undoFix).toHaveBeenCalledTimes(1);
  });

  it("does not blame checks that ran only before the fix", async () => {
    const harness = await _createHarness();
    _mockFix({
      harness,
      fix: {
        outcome: "unverified",
        exitCode: 1,
        result: { reason: "The model's answer ended early." },
      },
    });
    await harness.run();
    expect(_getFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(/could not be checked.*ended early/),
    });
    expect(undoFix).not.toHaveBeenCalled();
    expect(harness.lines.join("\n")).toMatch(/left no changes/);
  });

  it.each(["wall-time", "turn-limit", "unchanged-turns"] as const)(
    "ends the review after a %s stop",
    async (guardStop) => {
      const harness = await _createHarness();
      const { context } = harness;
      _mockFix({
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
      expect(_getFindings(context)).toMatchObject([
        { status: "open", reason: expect.stringContaining("exhausted") },
        { status: "open", reason: expect.stringContaining("No fix was tried") },
      ]);
    },
  );

  it.each(["tool-repetition", "assistant-repetition"] as const)(
    "goes on with the next finding after a %s stop",
    async (guardStop) => {
      const harness = await _createHarness();
      _mockFix({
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
      expect(_getFindings(harness.context)).toMatchObject([
        { status: "open" },
        { status: "reproduced" },
      ]);
    },
  );

  it("stops without an undo if nobody judged the fix", async () => {
    const harness = await _createHarness();
    _mockFix({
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
    expect(_getFindings(harness.context)[0]?.status).toBe("reproduced");
    expect(harness.context.getBuild().record.pendingUndo).toBeUndefined();
  });

  it("shows the files of a rejected fix that has no snapshot", async () => {
    const harness = await _createHarness();
    const { context, before } = harness;
    _mockFix({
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

  it("says that the checks of a rejected fix changed files", async () => {
    const harness = await _createHarness();
    _mockFix({
      harness,
      fix: {
        outcome: "unverified",
        content: "return date\n",
        result: {
          evidence: {
            results: [_createCheckResult({})],
            isTreeStable: false,
          } as StepResult["evidence"],
        },
      },
    });
    await harness.run();
    expect(undoFix).toHaveBeenCalledTimes(1);
    expect(_getFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(/Files changed while its checks ran/),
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
    const harness = await _createHarness({ overrides: { steps: [step] } });
    _mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
    await harness.run();
    expect(_getFindings(harness.context)[0]).toMatchObject({
      status: "open",
      reason: expect.stringMatching(
        /undo does not cover.*earlier, interrupted try/,
      ),
    });
  });

  it("finishes an undo that a signal interrupts", async () => {
    const controller = new AbortController();
    const harness = await _createHarness({ signal: controller.signal });
    _mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
    vi.mocked(undoFix).mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, copiesDirectory: "/copy" };
    });
    await harness.run();
    expect(harness.context.getBuild().record).toMatchObject({
      savedTree: harness.before,
      isTreeSaved: true,
    });
    expect(_getFindings(harness.context)[0]?.status).toBe("open");
  });
});

describe("finishPendingUndo", () => {
  it("keeps a failed undo pending, and finishes it when asked again", async () => {
    const harness = await _createHarness();
    const { context, before } = harness;
    _mockFix({ harness, fix: { outcome: "failed", content: "broken\n" } });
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
