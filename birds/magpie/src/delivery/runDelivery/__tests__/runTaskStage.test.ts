import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createRows,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import type { StepRecord } from "../../records/delivery.types.ts";
import { createDeliveryContext } from "../../runStep/__tests__/runStepTestHelpers.ts";
import { BuildStopError } from "../../runStep/buildStopError.ts";
import { runStep } from "../../runStep/runStep.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { createLockFixture } from "../../store/__tests__/workspaceLockTestHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { runTaskStage, type TaskStage } from "../runTaskStage.ts";

vi.mock("../../runStep/runStep.ts", () => {
  return { runStep: vi.fn() };
});

const _ALL_PASS = createRows({ dates: 0, types: 0, lint: 0, slow: 0 });

afterEach(async () => {
  vi.mocked(runStep).mockReset();
  await cleanupCheckpointTestFixtures();
});

/** Creates a build before its first stage, with files that were scanned. */
async function _createSession(
  options: Readonly<{ onClose?: (cwd: string) => Promise<void> }> = {},
) {
  const { scope } = await createLockFixture();
  await writeFile(join(scope.cwd, "date.ts"), "return null\n");
  const context = await createDeliveryContext({ scope, entry: "main.ts" });
  const savedTree = await captureTreeState({ scope });
  await context.save((record) => {
    return { ...record, savedTree, isTreeSaved: true };
  });
  const conversation: BuildConversation = {
    nonce: "e".repeat(32),
    sendStep: vi.fn(),
    close: vi.fn(async () => {
      await options.onClose?.(scope.cwd);
    }),
  };
  return { context, conversation, hasPlan: false };
}

/** Makes the next step end with these results. */
function _mockStep(
  options: Readonly<{ step: Partial<StepRecord>; isComplete: boolean }>,
): void {
  const { step, isComplete } = options;
  vi.mocked(runStep).mockImplementationOnce(async ({ label, kind }) => {
    return {
      step: createStep({ stepNumber: 1, label, kind, ...step }),
      evidence: { isComplete } as StepResult["evidence"],
    };
  });
}

/** Runs a stage that must stop the build, and returns the stop. */
async function _getStop(
  options: Readonly<{
    session: Awaited<ReturnType<typeof _createSession>>;
    stage: TaskStage;
  }>,
): Promise<BuildStopError["stop"]> {
  const error = await runTaskStage(options).catch((cause: unknown) => {
    return cause;
  });
  if (!(error instanceof BuildStopError)) {
    throw new Error("The stage did not stop the build.", { cause: error });
  }
  return error.stop;
}

/** Reads the build that a context holds. */
function _getRecord(context: DeliveryContext) {
  return context.getBuild().record;
}

describe("runTaskStage", () => {
  it("does not start with a check that has no result", async () => {
    const session = await _createSession();
    _mockStep({
      step: {
        rows: [
          ...createRows({ dates: 1, types: 0, lint: 0 }),
          { id: "slow", failureKind: "timeout" },
        ],
      },
      isComplete: false,
    });
    const stop = await _getStop({ session, stage: { kind: "start" } });

    // `dates` may fail before the first task. Only `slow` is in the way.
    expect(stop).toMatchObject({ stage: "starting run", failingIds: ["slow"] });
    expect(_getRecord(session.context).startRows).toBeUndefined();
    expect(session.conversation.close).toHaveBeenCalled();
  });

  it("saves the files that a leftover command wrote before it ended", async () => {
    const session = await _createSession({
      onClose: async (cwd) => {
        await writeFile(join(cwd, "late.txt"), "late\n");
      },
    });
    await session.context.save((record) => {
      return {
        ...record,
        startRows: createRows({ dates: 1, types: 0, lint: 0, slow: 1 }),
      };
    });
    _mockStep({
      step: { outcome: "failed", rows: createRows({ types: 1, lint: 0 }) },
      isComplete: true,
    });
    const stop = await _getStop({
      session,
      stage: { kind: "task", taskIndex: 0 },
    });

    expect(stop).toMatchObject({ stage: "T1", failingIds: ["types"] });
    const record = _getRecord(session.context);
    expect(record.isTreeSaved).toBe(true);
    expect(
      record.savedTree?.files.map((file) => {
        return file.path;
      }),
    ).toContain("late.txt");
  });

  it("accepts a red check when it repeats the checks after an edit", async () => {
    const session = await _createSession();
    const { context } = session;
    // The clock was set back between the acceptance and the run.
    await context.save((record) => {
      return {
        ...record,
        handEdits: [
          {
            acceptedAt: "2030-01-01T00:00:00.000Z",
            source: "hand",
            changes: [],
          },
        ],
      };
    });
    const startedAt = "2029-12-31T23:00:00.000Z";
    const rows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });
    _mockStep({ step: { rows, startedAt }, isComplete: true });
    await runTaskStage({ session, stage: { kind: "rerun" } });

    expect(vi.mocked(runStep).mock.calls[0]?.[0]).toMatchObject({
      label: "rerun after accepted changes",
      kind: "measurement",
      checks: _getRecord(context).checks,
    });
    // Otherwise this run would be due again, forever.
    expect(_getRecord(context).handEdits).toMatchObject([
      { acceptedAt: startedAt },
    ]);
  });

  it("saves the rows of a final run even if a check fails", async () => {
    const session = await _createSession();
    const rows = createRows({ dates: 1, types: 0, lint: 0, slow: 0 });
    _mockStep({ step: { rows }, isComplete: true });
    const stop = await _getStop({ session, stage: { kind: "final-run" } });

    expect(stop).toMatchObject({ stage: "final run", failingIds: ["dates"] });
    const record = _getRecord(session.context);
    expect(record.finalRows).toEqual(rows);
    expect(record.postTaskRows).toBeUndefined();
  });

  it("does not count a last run whose output was lost", async () => {
    const session = await _createSession();
    _mockStep({ step: { rows: _ALL_PASS }, isComplete: false });
    const stop = await _getStop({ session, stage: { kind: "post-task-run" } });

    expect(stop.reason).toMatch(/output of a check was lost/);
    expect(_getRecord(session.context).postTaskRows).toBeUndefined();
  });
});
