import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createBuildBeforeReview,
  createRows,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import type { BuildRecord, StepRecord } from "../../records/delivery.types.ts";
import { createDeliveryContext } from "../../runStep/__tests__/runStepTestHelpers.ts";
import { BuildStopError } from "../../runStep/buildStopError.ts";
import { runStep } from "../../runStep/runStep.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../runStep/runStep.types.ts";
import { createLockFixture } from "../../store/workspaceLockHelpers/__tests__/workspaceLockTestHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import {
  runTaskStage,
  type BuildSession,
  type TaskStage,
} from "./runTaskStage.ts";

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
): Promise<BuildSession> {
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

/** Makes the next step end with these results of its first checks. */
function _mockStep(
  options: Readonly<{ step: Partial<StepRecord>; isComplete: boolean }>,
): void {
  const { step, isComplete } = options;
  const results = step.rows?.map((row) => {
    return { ...row, phase: "baseline", beforeDigest: "", afterDigest: "" };
  });
  vi.mocked(runStep).mockImplementationOnce(async ({ label, kind }) => {
    return {
      step: createStep({ stepNumber: 1, label, kind, ...step }),
      evidence: { isComplete, results } as StepResult["evidence"],
    };
  });
}

/** Runs a stage that must stop the build, and returns the stop. */
async function _getStop(
  options: Readonly<{
    session: BuildSession;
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
function _getRecord(context: Readonly<DeliveryContext>): BuildRecord {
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

  it("says how to go on if a retried task cannot run its first checks", async () => {
    const session = await _createSession();
    const { context } = session;
    await context.save((record) => {
      return {
        ...record,
        startRows: createRows({ dates: 1, types: 0, lint: 0, slow: 1 }),
      };
    });
    const stopTask = async (
      rows: StepRecord["rows"],
    ): Promise<BuildStopError["stop"]> => {
      _mockStep({ step: { outcome: "unverified", rows }, isComplete: false });
      return _getStop({ session, stage: { kind: "task", taskIndex: 0 } });
    };
    const resumeCommand = `magpie --magpie-build --resume ${_getRecord(context).buildId}`;

    const unfinished = await stopTask([
      { id: "types", failureKind: "timeout" },
    ]);
    expect(unfinished.fix).toMatch(/^Check types could not finish \(timeout\)/);
    expect(unfinished.fix).toMatch(/resuming alone will repeat that/);
    expect(unfinished.fix).toContain(`\`${resumeCommand} --accept-changes\``);

    const refused = await stopTask([{ id: "types", failureKind: "denied" }]);
    expect(refused.fix).toBe(`Resume the build with \`${resumeCommand}\`.`);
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

  it("does not save a file that changed while a measurement ended", async () => {
    const session = await _createSession({
      onClose: async (cwd) => {
        await writeFile(join(cwd, "late.txt"), "late\n");
      },
    });
    const { savedTree } = _getRecord(session.context);
    _mockStep({ step: { outcome: "stopped", rows: [] }, isComplete: false });
    await _getStop({ session, stage: { kind: "start" } });

    // A measurement writes nothing, so this may be a person's edit.
    expect(_getRecord(session.context)).toMatchObject({
      savedTree,
      isTreeSaved: false,
    });
  });

  it("leaves files alone that the step already marked as unknown", async () => {
    const session = await _createSession();
    const { context } = session;
    const { savedTree } = _getRecord(context);
    await writeFile(join(context.scope.cwd, "date.ts"), "edited\n");
    await context.save((record) => {
      return { ...record, isTreeSaved: false };
    });
    _mockStep({ step: { outcome: "stopped", rows: [] }, isComplete: false });
    await _getStop({ session, stage: { kind: "start" } });

    expect(_getRecord(context)).toMatchObject({
      savedTree,
      isTreeSaved: false,
    });
  });

  it("accepts a red check when it repeats the checks after an edit", async () => {
    const session = await _createSession();
    const { context } = session;
    await context.save((record) => {
      return { ...record, isRerunDue: true };
    });
    const rows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });
    _mockStep({ step: { rows }, isComplete: true });
    await runTaskStage({ session, stage: { kind: "rerun" } });

    expect(vi.mocked(runStep).mock.calls[0]?.[0]).toMatchObject({
      label: "rerun after accepted changes",
      kind: "measurement",
      checks: _getRecord(context).checks,
    });
    expect(_getRecord(context).isRerunDue).toBe(false);
  });

  it.each<[string, StepRecord["rows"]]>([
    ["was refused", [{ id: "dates", failureKind: "denied" }]],
    ["lost its output", _ALL_PASS],
  ])("repeats the checks again if one %s", async (_name, rows) => {
    const session = await _createSession();
    await session.context.save((record) => {
      return { ...record, isRerunDue: true };
    });
    _mockStep({ step: { rows }, isComplete: false });
    const stop = await _getStop({ session, stage: { kind: "rerun" } });

    expect(stop.stage).toBe("rerun after accepted changes");
    expect(_getRecord(session.context).isRerunDue).toBe(true);
  });

  it.each<[TaskStage["kind"], TaskStage]>([
    ["start", { kind: "start" }],
    ["post-task-run", { kind: "post-task-run" }],
    ["final-run", { kind: "final-run" }],
  ])("needs no rerun after a %s", async (_kind, stage) => {
    const session = await _createSession();
    await session.context.save((record) => {
      return { ...record, isRerunDue: true };
    });
    _mockStep({ step: { rows: _ALL_PASS }, isComplete: true });
    await runTaskStage({ session, stage });

    expect(_getRecord(session.context).isRerunDue).toBe(false);
  });

  it.each([
    { kind: "post-task-run", field: "postTaskRows", otherField: "finalRows" },
    { kind: "final-run", field: "finalRows", otherField: "postTaskRows" },
  ] as const)(
    "still needs a rerun if a $kind has no result for a check",
    async ({ kind, field, otherField }) => {
      const session = await _createSession();
      const { context } = session;
      // No task links `slow`, and it failed at the start, so it may fail.
      const { steps } = createBuildBeforeReview();
      await context.save((record) => {
        return { ...record, steps, isRerunDue: true };
      });
      const rows: StepRecord["rows"] = [
        ...createRows({ dates: 0, types: 0, lint: 0 }),
        { id: "slow", failureKind: "denied" },
      ];
      _mockStep({ step: { rows }, isComplete: false });
      await runTaskStage({ session, stage: { kind } });

      const record = _getRecord(context);
      expect(record[field]).toEqual(rows);
      expect(record[otherField]).toBeUndefined();
      expect(record.isRerunDue).toBe(true);
    },
  );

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
