import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Check } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { BUILD_TEST_NONCE } from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import { readStepFile } from "../../buildChild/stepFileHelpers.ts";
import type {
  BuildConversation,
  SettledBuildStatus,
} from "../../conversation/buildConversation.types.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { BuildStopError } from "../buildStopError.ts";
import { runStep } from "../runStep.ts";
import type { DeliveryContext, RunStepOptions } from "../runStep.types.ts";
import { DATES_CHECK, createDeliveryContext } from "./runStepTestHelpers.ts";

type FakeStep = {
  /** What the fake child does in place of a real step. */
  onStep: (
    cwd: string,
    step: Parameters<BuildConversation["sendStep"]>[0],
  ) => Promise<Partial<SettledBuildStatus>>;
  signal?: AbortSignal;
  request?: Partial<RunStepOptions>;
  /** Saves the files of the workspace as those that the build starts from. */
  hasStartTree?: boolean;
  /** Runs after the build was saved and before the step starts. */
  beforeStep?: (cwd: string) => Promise<void>;
};

type FakeStepResult = {
  context: DeliveryContext;
  close: ReturnType<typeof vi.fn>;
  result: ReturnType<typeof runStep>;
};

afterEach(cleanupCheckpointTestFixtures);

/** Runs a step against a fake child in a real workspace and build record. */
async function _runFakeStep(
  options: Readonly<FakeStep>,
): Promise<FakeStepResult> {
  const fixture = await createCheckpointTempFixture();
  await mkdir(join(fixture.cwd, "src"), { recursive: true });
  await writeFile(join(fixture.cwd, "src", "date.ts"), "return null\n");
  const scope = await createWorkspace(fixture);
  const context = await createDeliveryContext({
    scope,
    entry: "/unused/main.ts",
    signal: options.signal,
  });
  if (options.hasStartTree === true) {
    const startTree = await captureTreeState({ scope });
    await context.save((record) => {
      return { ...record, startTree };
    });
  }
  await options.beforeStep?.(scope.cwd);
  const close = vi.fn(async () => {
    return undefined;
  });
  const conversation: BuildConversation = {
    nonce: BUILD_TEST_NONCE,
    sendStep: async (step) => {
      return {
        phase: "settled",
        buildId: context.getBuild().record.buildId,
        nonce: BUILD_TEST_NONCE,
        cwd: scope.cwd,
        stepNumber: step.stepNumber,
        outcome: "omitted",
        ...(await options.onStep(scope.cwd, step)),
      };
    },
    close,
  };
  const result = runStep({
    context,
    conversation,
    label: "T1",
    kind: "model",
    checks: [],
    message: "Build T1.",
    ...options.request,
  });
  result.catch(() => {
    return undefined;
  });
  return { context, close, result };
}

/** Creates a `completeRecord` that keeps what it was given and marks its save. */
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

/** Returns the error that ended the step. */
async function _getStopError(
  result: ReturnType<typeof runStep>,
): Promise<BuildStopError> {
  const error = await result.then(
    () => {
      return undefined;
    },
    (cause: unknown) => {
      return cause;
    },
  );
  if (!(error instanceof BuildStopError)) {
    throw new Error("The step did not stop the build.", { cause: error });
  }
  return error;
}

/** Returns the stop that ended the step. */
async function _getStop(
  result: ReturnType<typeof runStep>,
): Promise<BuildStopError["stop"]> {
  return (await _getStopError(result)).stop;
}

describe("runStep saves each step", () => {
  it("writes the step first and saves the files last", async () => {
    let savedDuringStep: unknown;
    let stepFile: unknown;
    const { context, result } = await _runFakeStep({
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
    const { context, close, result } = await _runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "src", "date.ts"), "half done\n");
        throw new Error("Build RPC child exited early.");
      },
    });

    expect(await _getStop(result)).toEqual({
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
    const { context, result } = await _runFakeStep({
      onStep: async (_cwd, { onSnapshot }) => {
        onSnapshot?.(guardRunId);
        throw new Error("Build RPC child exited early.");
      },
    });

    expect((await _getStopError(result)).guardRunId).toBe(guardRunId);
    expect(context.getBuild().record.steps).toMatchObject([{ guardRunId }]);
  });

  it("keeps the last saved files when the step never began", async () => {
    const { context, result } = await _runFakeStep({
      onStep: async () => {
        return {};
      },
    });
    await result;
    const { savedTree } = context.getBuild().record;
    await rm(join(context.scope.cwd, "src", "date.ts"));
    await symlink("elsewhere", join(context.scope.cwd, "src", "date.ts"));
    const { sendStep, result: nextResult } = _runNextStep(context);
    const stop = await _getStop(nextResult);

    expect(stop.reason).toContain("src/date.ts");
    expect(sendStep).not.toHaveBeenCalled();
    expect(context.getBuild().record).toMatchObject({
      savedTree,
      isTreeSaved: false,
    });
  });

  it("stops when files changed since the last step", async () => {
    const { context, result } = await _runFakeStep({
      onStep: async () => {
        return {};
      },
    });
    await result;
    const { savedTree } = context.getBuild().record;
    await writeFile(join(context.scope.cwd, "late.txt"), "late\n");
    const { sendStep, result: nextResult } = _runNextStep(context);
    const { stop, guardRunId } = await _getStopError(nextResult);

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
    const { context, result } = await _runFakeStep({
      onStep: async () => {
        return {};
      },
      hasStartTree: true,
      beforeStep: async (cwd) => {
        await writeFile(join(cwd, "late.txt"), "late\n");
      },
    });

    expect((await _getStop(result)).reason).toContain("late.txt");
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
      const { context, result } = await _runFakeStep({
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
    const { context, result } = await _runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "half.ts"), "half done\n");
        throw new Error("Build RPC child exited early.");
      },
    });
    await _getStop(result);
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
    const { close, result } = await _runFakeStep({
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

describe("runStep doubts what the child says", () => {
  const _CHECKS: readonly Check[] = [DATES_CHECK];

  it.each<[string, Partial<SettledBuildStatus>, Partial<RunStepOptions>]>([
    ["omitted checks", { outcome: "omitted" }, { checks: _CHECKS }],
    ["a pass without checks", { outcome: "verified" }, {}],
    ["a measured model step", { outcome: "measured" }, {}],
    [
      "a verified measurement",
      { outcome: "verified" },
      { kind: "measurement", checks: _CHECKS, message: undefined },
    ],
    [
      "an unreproduced finding that nobody asked for",
      { outcome: "not-reproduced" },
      { checks: _CHECKS },
    ],
    ["a pass without a ledger", { outcome: "verified" }, { checks: _CHECKS }],
    [
      "a ledger that does not exist",
      {
        outcome: "verified",
        guardRunId: "0".repeat(32),
        ledgerSha256: "0".repeat(64),
      },
      { checks: _CHECKS },
    ],
    [
      "a snapshot that does not exist",
      { outcome: "omitted", guardRunId: "0".repeat(32) },
      {},
    ],
    [
      "a measurement without a snapshot",
      { outcome: "measured" },
      { kind: "measurement", message: undefined },
    ],
  ])("stops on %s", async (_label, status, request) => {
    const { context, close, result } = await _runFakeStep({
      onStep: async () => {
        return status;
      },
      request,
    });

    expect((await _getStop(result)).stage).toBe("T1");
    expect(close).toHaveBeenCalled();
    expect(context.getBuild().record.steps).toMatchObject([
      { outcome: "stopped" },
    ]);
  });

  it("stops when files changed without a snapshot", async () => {
    const { result } = await _runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "made.ts"), "new\n");
        return { outcome: "omitted" };
      },
    });

    expect((await _getStop(result)).reason).toContain("made.ts");
  });

  it("does not accept an omitted step after an abort", async () => {
    const controller = new AbortController();
    const { result } = await _runFakeStep({
      signal: controller.signal,
      onStep: async () => {
        controller.abort();
        return { outcome: "omitted" };
      },
    });

    expect((await _getStop(result)).reason).toContain("aborted");
  });

  it("leaves the workspace as the step left it", async () => {
    const { context, result } = await _runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "src", "date.ts"), "half done\n");
        return { outcome: "verified" };
      },
    });
    await _getStop(result);

    expect(
      await readFile(join(context.scope.cwd, "src", "date.ts"), "utf8"),
    ).toBe("half done\n");
  });
});

describe("completeRecord", () => {
  it("adds to the save of the step, after the child has exited", async () => {
    const { completeRecord, finished } = _createCompletion();
    let projectFile = "";
    const { context, close, result } = await _runFakeStep({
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
    const { context, result } = await _runFakeStep({
      onStep: async (cwd) => {
        const path = join(cwd, "src", "date.ts");
        await rm(path);
        await symlink("elsewhere", path);
        return { outcome: "stopped", guardStop: "wall-time" };
      },
      request: { completeRecord },
    });
    await _getStopError(result);
    const { record } = context.getBuild();
    expect(finished).toEqual([]);
    expect(record.isTreeSaved).toBe(false);
    expect(record.savedTree?.files).toHaveLength(1);
  });
});
