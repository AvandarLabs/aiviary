import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { BUILD_TEST_NONCE } from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import { readStepFile } from "../../buildChild/stepFileHelpers/stepFileHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { runStep } from "../runStep.ts";
import type { DeliveryContext, RunStepOptions } from "../runStep.types.ts";
import {
  type FakeStep,
  getStop,
  getStopError,
  runFakeStep,
} from "./runStepTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/**
 * Creates a `completeRecord` that keeps what it was given and marks its save.
 */
function _createCompletion(): {
  completeRecord: NonNullable<RunStepOptions["completeRecord"]>;
  finished: Array<Parameters<NonNullable<RunStepOptions["completeRecord"]>>[0]>;
} {
  const finished: Array<
    Parameters<NonNullable<RunStepOptions["completeRecord"]>>[0]
  > = [];
  return {
    finished,
    completeRecord: (step) => {
      finished.push(step);
      return { ...step.record, base: "added-by-the-caller" };
    },
  };
}

/** Runs a second step in the same build and returns how often it was sent. */
function _runNextStep(context: Readonly<DeliveryContext>): {
  sendStep: ReturnType<typeof vi.fn>;
  result: ReturnType<typeof runStep>;
} {
  const sendStep = vi.fn(async () => {
    return {
      phase: "settled",
      buildId: context.getBuild().record.buildId,
      nonce: BUILD_TEST_NONCE,
      cwd: context.scope.cwd,
      stepNumber: 2,
      outcome: "omitted",
    } as const;
  });
  return {
    sendStep,
    result: runStep({
      context,
      conversation: {
        nonce: BUILD_TEST_NONCE,
        sendStep,
        close: async () => {
          return undefined;
        },
      },
      label: "T2",
      kind: "model",
      checks: [],
      message: "Build T2.",
    }),
  };
}

describe("runStep saves each step", () => {
  it("writes the step first and saves the files last", async () => {
    let savedDuringStep: unknown;
    let stepFile: unknown;
    const { context, result } = await runFakeStep({
      onStep: async () => {
        const { scope, getBuild } = context;
        const { record } = getBuild();
        savedDuringStep = record.isTreeSaved;
        stepFile = await readStepFile({ scope, buildId: record.buildId });
        return {};
      },
    });
    const { step } = await result;

    expect(savedDuringStep).toBe(false);
    expect(stepFile).toMatchObject({
      stepNumber: 1,
      nonce: BUILD_TEST_NONCE,
      kind: "model",
      checks: [],
    });
    expect(step).toMatchObject({
      stepNumber: 1,
      label: "T1",
      kind: "model",
      outcome: "omitted",
      changes: [],
    });
    const { record } = context.getBuild();
    expect(record.steps).toEqual([step]);
    expect(record.isTreeSaved).toBe(true);
    expect(record.savedTree?.files).toMatchObject([{ path: "src/date.ts" }]);
  });

  it("stops when the child is lost, and keeps its partial work", async () => {
    const { context, close, result } = await runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "src", "date.ts"), "half done\n");
        throw new Error("Build RPC child exited early.");
      },
    });

    expect(await getStop(result)).toEqual({
      stage: "T1",
      reason: "Build RPC child exited early.",
      fix: expect.stringContaining(
        `--resume ${context.getBuild().record.buildId}`,
      ),
      failingIds: [],
    });
    expect(close).toHaveBeenCalled();
    const { record } = context.getBuild();
    expect(record.isTreeSaved).toBe(true);
    expect(record.steps).toMatchObject([
      {
        outcome: "stopped",
        changes: [{ path: "src/date.ts", change: "changed" }],
      },
    ]);
  });

  it("names the snapshot of a child that was lost", async () => {
    const guardRunId = "a".repeat(32);
    const { context, result } = await runFakeStep({
      onStep: async (_cwd, { onSnapshot }) => {
        onSnapshot?.(guardRunId);
        throw new Error("Build RPC child exited early.");
      },
    });

    expect((await getStopError(result)).guardRunId).toBe(guardRunId);
    expect(context.getBuild().record.steps).toMatchObject([{ guardRunId }]);
  });

  it("keeps the last saved files when the step never began", async () => {
    const { context, result } = await runFakeStep({
      onStep: async () => {
        return {};
      },
    });
    await result;
    const { savedTree } = context.getBuild().record;
    await rm(join(context.scope.cwd, "src", "date.ts"));
    await symlink("elsewhere", join(context.scope.cwd, "src", "date.ts"));
    const { sendStep, result: nextResult } = _runNextStep(context);
    const stop = await getStop(nextResult);

    expect(stop.reason).toContain("src/date.ts");
    expect(sendStep).not.toHaveBeenCalled();
    expect(context.getBuild().record).toMatchObject({
      savedTree,
      isTreeSaved: false,
    });
  });

  it("stops when files changed since the last step", async () => {
    const { context, result } = await runFakeStep({
      onStep: async () => {
        return {};
      },
    });
    await result;
    const { savedTree } = context.getBuild().record;
    await writeFile(join(context.scope.cwd, "late.txt"), "late\n");
    const { sendStep, result: nextResult } = _runNextStep(context);
    const { stop, guardRunId } = await getStopError(nextResult);

    expect(stop.reason).toBe(
      "Files changed before T2 started: late.txt. A person, or a process that this build left running, may have written them.",
    );
    expect(guardRunId).toBeUndefined();
    expect(sendStep).not.toHaveBeenCalled();
    const { record } = context.getBuild();
    // Nobody knows who changed them, so they must not count as a hand edit.
    expect(record).toMatchObject({ savedTree, isTreeSaved: false });
    expect(record.steps.at(-1)).toMatchObject({
      outcome: "stopped",
      changes: [],
    });
  });

  it("stops when files changed before the first step", async () => {
    const { context, result } = await runFakeStep({
      onStep: async () => {
        return {};
      },
      hasStartTree: true,
      beforeStep: async (cwd) => {
        await writeFile(join(cwd, "late.txt"), "late\n");
      },
    });

    expect((await getStop(result)).reason).toContain("late.txt");
    const { startTree, savedTree } = context.getBuild().record;
    expect(savedTree).toEqual(startTree);
  });

  it.each<[string, FakeStep["onStep"]]>([
    [
      "is lost",
      async () => {
        throw new Error("Build RPC child was cancelled.");
      },
    ],
    [
      "reports an abort",
      async () => {
        return { outcome: "stopped", reason: "The run was aborted." };
      },
    ],
  ])(
    "keeps the older files when a measurement %s after an edit",
    async (_name, endStep) => {
      const { context, result } = await runFakeStep({
        onStep: async (cwd, step) => {
          await writeFile(join(cwd, "src", "date.ts"), "edited by hand\n");
          return endStep(cwd, step);
        },
        hasStartTree: true,
        request: { kind: "measurement", message: undefined },
      });
      await result.catch(() => {
        return undefined;
      });

      // A measurement may not change files, so a resume must show the edit.
      const { record } = context.getBuild();
      expect(record.steps).toMatchObject([{ outcome: "stopped" }]);
      expect(record.savedTree).toEqual(record.startTree);
      expect(record.isTreeSaved).toBe(false);
    },
  );

  it("goes on after the build's own partial work", async () => {
    const { context, result } = await runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "half.ts"), "half done\n");
        throw new Error("Build RPC child exited early.");
      },
    });
    await getStop(result);
    await expect(_runNextStep(context).result).resolves.toMatchObject({
      step: { outcome: "omitted", changes: [] },
    });

    await context.save((record) => {
      return { ...record, isTreeSaved: false };
    });
    await writeFile(join(context.scope.cwd, "half.ts"), "after a crash\n");
    await expect(_runNextStep(context).result).resolves.toMatchObject({
      step: { outcome: "omitted", changes: [] },
    });
  });

  it("closes the child before it saves a stopped step", async () => {
    const { close, result } = await runFakeStep({
      onStep: async () => {
        return { outcome: "stopped", reason: "The run was aborted." };
      },
    });

    await expect(result).resolves.toMatchObject({
      step: { outcome: "stopped" },
      reason: "The run was aborted.",
    });
    expect(close).toHaveBeenCalled();
  });
});

describe("completeRecord", () => {
  it("adds to the save of the step, after the child has exited", async () => {
    const { completeRecord, finished } = _createCompletion();
    let projectFile = "";
    const { context, close, result } = await runFakeStep({
      onStep: async (cwd) => {
        projectFile = join(cwd, "src", "date.ts");
        return { outcome: "stopped", guardStop: "wall-time" };
      },
      request: { completeRecord },
    });
    // A command that the model left running writes until the child is gone.
    close.mockImplementation(async () => {
      await writeFile(projectFile, "written at the exit\n");
      return undefined;
    });
    const { step } = await result;

    const { record } = context.getBuild();
    expect(record.steps).toEqual([step]);
    expect(record.base).toBe("added-by-the-caller");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.result).toMatchObject({ step, guardStop: "wall-time" });
    expect(finished[0]?.before).not.toEqual(finished[0]?.after);
    expect(record.savedTree).toEqual(finished[0]?.after);
    expect(finished[0]?.after).toEqual(
      await captureTreeState({ scope: context.scope }),
    );
  });

  it("does not take files that it could not read for the build's", async () => {
    const { completeRecord, finished } = _createCompletion();
    const { context, result } = await runFakeStep({
      onStep: async (cwd) => {
        const path = join(cwd, "src", "date.ts");
        await rm(path);
        await symlink("elsewhere", path);
        return { outcome: "stopped", guardStop: "wall-time" };
      },
      request: { completeRecord },
    });
    await getStopError(result);
    const { record } = context.getBuild();
    expect(finished).toEqual([]);
    expect(record.isTreeSaved).toBe(false);
    expect(record.savedTree?.files).toHaveLength(1);
  });
});
