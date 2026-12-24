import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { applyAnswers } from "../../applyAnswers/applyAnswers.ts";
import { DRAFT_FILENAME, PROGRESS_FILENAME } from "../store.constants.ts";
import { publishDraft, readPlan, saveProgress } from "../storeHelpers.ts";
import {
  EMPTY_DECLARATIONS,
  FIXED_NOW,
  PLAN_GOAL,
  hashFileBytes,
  makeDraftFixture,
} from "./storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPlanHarness,
} from "./storeTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("planning store round-trip and hashing", () => {
  it("round-trips partial answers and a frozen draft with independent raw-byte SHA-256 and private modes", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });
    expect(initial.runId).toMatch(/^[0-9a-f]{32}$/);

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
      now: () => {
        return FIXED_NOW;
      },
    });
    expect(created.state).toBe("questions");
    expect(created.draft).toBeUndefined();
    expect(created.draftSha256).toBeUndefined();
    expect(created.decision).toBeUndefined();
    expect(created.receipt).toBeUndefined();

    const plansDir = join(harness.home, "plans");
    const runDir = join(plansDir, initial.runId);
    const plansStats = await lstat(plansDir, { bigint: true });
    const runStats = await lstat(runDir, { bigint: true });
    const progressStats = await lstat(join(runDir, PROGRESS_FILENAME), {
      bigint: true,
    });
    expect(Number(plansStats.mode & 0o7777n)).toBe(0o700);
    expect(Number(runStats.mode & 0o7777n)).toBe(0o700);
    expect(Number(progressStats.mode & 0o7777n)).toBe(0o600);
    expect(progressStats.nlink).toBe(1n);

    // Partial answer Q1 via dismissal keeps recommended option B.
    const partialResolutions = applyAnswers({
      questions: created.progress.questions,
      resolutions: created.progress.resolutions,
      answers: JSON.stringify({ Q1: "dismiss" }),
    });
    const afterPartial = await saveProgress({
      scope: harness.scope,
      expected: created,
      progress: { ...created.progress, resolutions: partialResolutions },
    });
    expect(afterPartial.state).toBe("questions");
    expect(afterPartial.progress.resolutions).toEqual([
      {
        questionId: "Q1",
        optionId: "B",
        source: "dismissed",
        reason: "Typed results stay explicit across callers.",
        changeCondition: "Switch to throwing if callers require throws.",
      },
    ]);

    // Cannot publish a draft while Q2 is still unanswered.
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: afterPartial,
        draft: makeDraftFixture(),
      }),
    ).rejects.toThrow(/question|resolved/i);

    // Finish answering Q2 and publish draft with paraphrased model goal.
    const finalResolutions = applyAnswers({
      questions: afterPartial.progress.questions,
      resolutions: afterPartial.progress.resolutions,
      answers: JSON.stringify({ Q2: "A" }),
    });
    const answered = await saveProgress({
      scope: harness.scope,
      expected: afterPartial,
      progress: { ...afterPartial.progress, resolutions: finalResolutions },
    });
    const pending = await publishDraft({
      scope: harness.scope,
      expected: answered,
      draft: makeDraftFixture({ goal: "Model paraphrased date goal." }),
      now: () => {
        return FIXED_NOW;
      },
    });

    const draftPath = join(runDir, DRAFT_FILENAME);
    const independentSha = await hashFileBytes(draftPath);
    const draftStats = await lstat(draftPath, { bigint: true });
    expect(Number(draftStats.mode & 0o7777n)).toBe(0o600);
    expect(draftStats.nlink).toBe(1n);
    expect(pending.state).toBe("pending");
    expect(pending.draftSha256).toBe(independentSha);
    expect(pending.files.draft?.sha256).toBe(independentSha);
    expect(pending.progress.draftPin?.sha256).toBe(independentSha);
    expect(pending.progress.draftPin?.identity).toEqual({
      dev: draftStats.dev.toString(10),
      ino: draftStats.ino.toString(10),
    });
    expect(pending.draft?.spec.goal).toBe(PLAN_GOAL);
    expect(pending.draft?.selectedApproach).toEqual({
      questionId: "Q1",
      optionId: "B",
      label: "Return typed invalid-date result",
      consequences: "Callers inspect explicit result variants.",
      source: "dismissed",
    });
    expect(pending.draft?.assumptions).toHaveLength(1);
    expect(pending.draft?.assumptions[0]?.optionId).toBe("B");
    expect(
      pending.coverage?.map((row) => {
        return [row.criterionId, row.taskId, row.method, row.verified];
      }),
    ).toEqual([
      ["C1", "T1", "check", false],
      ["C2", "T2", "manual", false],
    ]);
    expect(pending.receipt).toBeUndefined();

    // Fresh read from disk matches frozen pending state exactly.
    const reread = await readPlan({
      scope: harness.scope,
      id: initial.runId,
    });
    expect(reread).toEqual(pending);
  });

  it("persists standard depth with zero questions and no selectedApproach", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const pending = await publishDraft({
      scope: harness.scope,
      expected: created,
      draft: makeDraftFixture({ useDeclaredCheck: false }),
    });
    expect(pending.state).toBe("pending");
    expect(pending.draft?.selectedApproach).toBeUndefined();
    expect(pending.draft?.assumptions).toEqual([]);
    expect(pending.draft?.inputs.depth).toBe("standard");
  });
});
