import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import type { CheckResult } from "../../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  GUARD_RUN_ID,
  createFinding,
  createRound,
  createStep,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import type { BuildConversation } from "../../../conversation/buildConversation.types.ts";
import type {
  BuildRecord,
  FindingRecord,
  StepOutcome,
  TreeState,
} from "../../../records/delivery.types.ts";
import { createReviewContext } from "../../../review/__tests__/reviewTestHelpers.ts";
import { runStep } from "../../../runStep/runStep.ts";
import type {
  DeliveryContext,
  StepResult,
} from "../../../runStep/runStep.types.ts";
import { captureTreeState } from "../../../treeState/treeStateHelpers.ts";
import { runFixStage } from "../runFixStage.ts";

/** Conversation of every scripted fix. */
export const FAKE_CONVERSATION: BuildConversation = {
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
export function createCheckResult(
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
export async function createFixHarness(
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

/**
 * Makes the next step end like a scripted fix, and saves it like a real one.
 */
export function mockFix(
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
export function getLatestFindings(context: DeliveryContext): FindingRecord[] {
  return context.getBuild().record.rounds.at(-1)?.findings ?? [];
}
