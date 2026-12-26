import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  DELIVERY_CHECKS,
  GUARD_RUN_ID,
  createFinding,
  createRound,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../../conversation/openBuildConversation.ts";
import type { StepEvidence } from "../../evidence/readStepEvidence.ts";
import type {
  FindingRecord,
  RoundRecord,
} from "../../records/delivery.types.ts";
import { BuildStopError } from "../../runStep/buildStopError.ts";
import { runStep } from "../../runStep/runStep.ts";
import type { StepResult } from "../../runStep/runStep.types.ts";
import { reproduceFindings } from "./reproduceFindings.ts";
import {
  createReviewContext,
  type ReviewHarness,
} from "../__tests__/reviewTestHelpers.ts";

vi.mock("../../conversation/openBuildConversation.ts");
vi.mock("../../runStep/runStep.ts");

const _CONVERSATION: BuildConversation = {
  nonce: "a".repeat(32),
  sendStep: vi.fn(),
  close: vi.fn(),
};

/** Creates what a measurement returns for one row. */
function _createResult(
  options: Readonly<{
    row: Pick<StepEvidence["rows"][number], "exitCode" | "failureKind">;
    isComplete?: boolean;
    reason?: string;
  }>,
): StepResult {
  const { row, reason } = options;
  const { isComplete = row.failureKind === undefined } = options;
  const rows = [{ id: "fix-R1F1", ...row }];
  return {
    step: createStep({ stepNumber: 6, label: "reproduce R1F1", rows }),
    evidence: {
      verdict: "unverified",
      startRows: rows,
      rows,
      results: [],
      repairs: 0,
      isComplete,
      isTreeStable: true,
      isCurrent: true,
    },
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Creates the stop of a build child that was lost. */
function _createStop(
  options: Readonly<{ guardRunId?: string }>,
): BuildStopError {
  return new BuildStopError({
    ...options,
    stop: {
      stage: "reproduce R1F1",
      reason: "The child is gone.",
      fix: "Resume the build.",
      failingIds: [],
    },
  });
}

/** Creates a finding whose command has not run. */
function _createProposed(
  overrides: Readonly<Pick<FindingRecord, "id"> & Partial<FindingRecord>>,
): FindingRecord {
  return createFinding({ status: "proposed", ...overrides });
}

/** Runs the reproduction of a round that a build has saved. */
async function _reproduce(
  options: Readonly<{ rounds: RoundRecord[]; signal?: AbortSignal }>,
): Promise<ReviewHarness & { run: () => Promise<RoundRecord> }> {
  const { rounds, signal } = options;
  const harness = await createReviewContext({ signal, overrides: { rounds } });
  const round = rounds.at(-1) ?? createRound();
  return {
    ...harness,
    run: () => {
      return reproduceFindings({ context: harness.context, round });
    },
  };
}

beforeEach(() => {
  vi.mocked(openBuildConversation).mockResolvedValue(_CONVERSATION);
  vi.mocked(_CONVERSATION.close).mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.resetAllMocks();
  await cleanupCheckpointTestFixtures();
});

describe("reproduceFindings", () => {
  it("runs each command as its own measurement in one child", async () => {
    const lintCommand = DELIVERY_CHECKS[2]?.command ?? "";
    const findings = [
      _createProposed({ id: "R1F1" }),
      _createProposed({ id: "R1F2", command: lintCommand, checkId: "lint" }),
    ];
    const { context, lines, run } = await _reproduce({
      rounds: [createRound({ findings })],
    });
    vi.mocked(runStep).mockResolvedValue(
      _createResult({ row: { exitCode: 1 } }),
    );
    const round = await run();

    const requests = vi.mocked(runStep).mock.calls.map(([request]) => {
      const { label, kind, checks, message } = request;
      return { label, kind, checks, message };
    });
    expect(requests).toEqual([
      {
        label: "reproduce R1F1",
        kind: "measurement",
        checks: [{ id: "fix-R1F1", command: findings[0]?.command }],
        message: undefined,
      },
      {
        label: "reproduce R1F2",
        kind: "measurement",
        checks: [{ id: "lint", command: lintCommand }],
        message: undefined,
      },
    ]);
    expect(round).toMatchObject({
      status: "open",
      findings: [{ status: "reproduced" }, { status: "reproduced" }],
    });
    expect(context.getBuild().record.rounds).toEqual([round]);
    expect(openBuildConversation).toHaveBeenCalledTimes(1);
    expect(_CONVERSATION.close).toHaveBeenCalledTimes(1);
    expect(lines.join("\n")).toMatch(/R1F1.*reproduced/);
  });

  it.each([1, 125])("accepts exit %i", async (exitCode) => {
    const { run } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
    });
    vi.mocked(runStep).mockResolvedValue(_createResult({ row: { exitCode } }));
    expect((await run()).findings[0]?.status).toBe("reproduced");
  });

  it.each<[string, StepResult, RegExp]>([
    ["exit 0", _createResult({ row: { exitCode: 0 } }), /succeeded/],
    ["exit 126", _createResult({ row: { exitCode: 126 } }), /could not run/],
    ["exit 127", _createResult({ row: { exitCode: 127 } }), /could not run/],
    ["exit 137", _createResult({ row: { exitCode: 137 } }), /exit 137/],
    [
      "a refusal",
      _createResult({
        row: { failureKind: "denied" },
        reason: "Check fix-R1F1 did not finish (denied).",
      }),
      /denied/,
    ],
    [
      "a timeout",
      _createResult({
        row: { failureKind: "timeout" },
        reason: "Check fix-R1F1 did not finish (timeout).",
      }),
      /timeout/,
    ],
    [
      "lost output",
      _createResult({ row: { exitCode: 1 }, isComplete: false }),
      /output/,
    ],
  ])("does not count %s", async (_name, result, reason) => {
    const { lines, run } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
    });
    vi.mocked(runStep).mockResolvedValue(result);
    const { findings } = await run();

    expect(findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(reason) },
    ]);
    expect(lines.join("\n")).toMatch(/R1F1.*unverified/);
    expect(lines.join("\n")).toMatch(reason);
  });

  it("does not run a finding that repeats an earlier one", async () => {
    const tried = createFinding({ id: "R1F1", status: "open" });
    const { command, path, excerpt } = tried;
    const { run } = await _reproduce({
      rounds: [
        createRound({ status: "ended", findings: [tried] }),
        createRound({
          round: 2,
          findings: [
            _createProposed({ id: "R2F1", command }),
            _createProposed({ id: "R2F2", path, excerpt, line: 9 }),
          ],
        }),
      ],
    });
    const { findings } = await run();

    expect(findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(/repeats/) },
      { status: "unverified", reason: expect.stringMatching(/repeats/) },
    ]);
    expect(openBuildConversation).not.toHaveBeenCalled();
    expect(runStep).not.toHaveBeenCalled();
  });

  it("runs again what an earlier round never reproduced", async () => {
    const earlier = createFinding({ id: "R1F1", status: "unverified" });
    const { command } = earlier;
    const { run } = await _reproduce({
      rounds: [
        createRound({ status: "ended", findings: [earlier] }),
        createRound({
          round: 2,
          findings: [_createProposed({ id: "R2F1", command })],
        }),
      ],
    });
    vi.mocked(runStep).mockResolvedValue(
      _createResult({ row: { exitCode: 1 } }),
    );
    expect((await run()).findings[0]?.status).toBe("reproduced");
  });

  it("saves each result, so a resume runs only the rest", async () => {
    const findings = [
      _createProposed({ id: "R1F1" }),
      _createProposed({ id: "R1F2" }),
      _createProposed({ id: "R1F3" }),
    ];
    const { context, run } = await _reproduce({
      rounds: [createRound({ findings })],
    });
    vi.mocked(runStep)
      .mockResolvedValueOnce(_createResult({ row: { exitCode: 1 } }))
      .mockRejectedValueOnce(_createStop({ guardRunId: GUARD_RUN_ID }));
    await expect(run()).rejects.toThrow("The child is gone.");
    const [savedRound] = context.getBuild().record.rounds;
    expect(savedRound?.findings).toMatchObject([
      { status: "reproduced" },
      { status: "unverified", reason: expect.stringMatching(/child is gone/) },
      { status: "proposed" },
    ]);
    expect(_CONVERSATION.close).toHaveBeenCalled();

    vi.mocked(runStep).mockResolvedValue(
      _createResult({ row: { exitCode: 0 } }),
    );
    const round = await reproduceFindings({
      context,
      round: savedRound ?? createRound(),
    });
    expect(round.findings).toMatchObject([
      { status: "reproduced" },
      { status: "unverified" },
      { status: "unverified", reason: expect.stringMatching(/succeeded/) },
    ]);
    expect(runStep).toHaveBeenCalledTimes(3);
  });

  it.each<[string, () => Promise<StepResult>]>([
    [
      "the step stops before it takes a snapshot",
      async () => {
        throw _createStop({});
      },
    ],
    [
      "the step cannot be saved",
      async () => {
        throw new Error("The disk is full.");
      },
    ],
    [
      "a guard stops it before it takes a snapshot",
      async () => {
        const { step } = _createResult({ row: { exitCode: 1 } });
        return { step: { ...step, outcome: "stopped", guardRunId: undefined } };
      },
    ],
  ])("runs a command later if %s", async (...testCase) => {
    const [, settle] = testCase;
    const { context, run } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
    });
    vi.mocked(runStep).mockImplementation(settle);
    await expect(run()).rejects.toThrow();
    expect(context.getBuild().record.rounds[0]?.findings).toMatchObject([
      { status: "proposed" },
    ]);
  });

  it("stops the build if a guard cut the command off", async () => {
    const { context, run } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
    });
    const { step } = _createResult({ row: { exitCode: 1 } });
    vi.mocked(runStep).mockResolvedValue({
      step: { ...step, outcome: "stopped" },
      reason: "The guard stopped the run.",
    });
    await expect(run()).rejects.toThrow(BuildStopError);
    expect(context.getBuild().record.rounds[0]?.findings).toMatchObject([
      { status: "unverified", reason: expect.stringMatching(/guard stopped/) },
    ]);
  });

  it.each<[string, (step: StepResult["step"]) => Promise<StepResult>]>([
    [
      "throws",
      async () => {
        throw new Error("The run was aborted.");
      },
    ],
    [
      "is stopped",
      async (step) => {
        return { step: { ...step, outcome: "stopped" } };
      },
    ],
  ])(
    "runs a command again if the person aborted it and it %s",
    async (...testCase) => {
      const [, settle] = testCase;
      const controller = new AbortController();
      const { context, run } = await _reproduce({
        rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
        signal: controller.signal,
      });
      vi.mocked(runStep).mockImplementation(async () => {
        controller.abort();
        return settle(_createResult({ row: { exitCode: 1 } }).step);
      });
      await expect(run()).rejects.toThrow();
      expect(context.getBuild().record.rounds[0]?.findings).toMatchObject([
        { status: "proposed" },
      ]);
    },
  );

  it("reports the stop even if the finding cannot be saved", async () => {
    const { context } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
    });
    vi.mocked(runStep).mockRejectedValue(
      _createStop({ guardRunId: GUARD_RUN_ID }),
    );
    const brokenContext = {
      ...context,
      save: async () => {
        throw new Error("The disk is full.");
      },
    };
    const [round] = context.getBuild().record.rounds;
    await expect(
      reproduceFindings({
        context: brokenContext,
        round: round ?? createRound(),
      }),
    ).rejects.toThrow("The child is gone.");
  });

  it("runs nothing after an interruption", async () => {
    const { run } = await _reproduce({
      rounds: [createRound({ findings: [_createProposed({ id: "R1F1" })] })],
      signal: AbortSignal.abort(),
    });
    await expect(run()).rejects.toThrow(/interrupted/);
    expect(runStep).not.toHaveBeenCalled();
  });
});
